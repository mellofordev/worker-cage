import type { Meter } from "../core/meter.ts";
import type { Consumer } from "../core/resources.ts";
import type { Invocation } from "./invocation.ts";

const metadataBytes = 100;

function size(body: unknown, meter: Meter, type?: QueueContentType) {
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body))
    return body.byteLength + metadataBytes;
  let data: string | undefined;
  try {
    data = typeof body === "string" && type !== "json" ? body : JSON.stringify(body);
  } catch {
    meter.warn("Some queue messages are not JSON-compatible. Each counts as a single chunk.");
  }
  return new TextEncoder().encode(data).byteLength + metadataBytes;
}

function units(bytes: number) {
  return Math.ceil(bytes / 64_000);
}

function sum(values: number[]) {
  return values.reduce((total, n) => total + n, 0);
}

export function producer(
  queue: Queue,
  name: string,
  consumed: boolean,
  meter: Meter,
  invocation: Invocation,
): Queue {
  async function send<T>(messages: MessageSendRequest[], operation: () => Promise<T>) {
    invocation.internalSubrequest();
    meter.checkFixed("queues.batchMessages", messages.length);
    const sizes = messages.map(({ body, contentType }) => size(body, meter, contentType));
    for (const bytes of sizes) meter.checkFixed("queues.messageBytes", bytes);
    meter.checkFixed("queues.batchBytes", sum(sizes));
    meter.enqueue(name, messages.length, sum(sizes.map(units)));
    const pending = consumed ? messages.length : 0;
    meter.state.pendingMessages += pending;
    try {
      return await operation();
    } catch (error) {
      meter.state.pendingMessages -= pending;
      throw error;
    }
  }

  return {
    async metrics() {
      invocation.internalSubrequest();
      return queue.metrics();
    },
    send: (body, options) => send([{ body, ...options }], () => queue.send(body, options)),
    sendBatch(iterable, options) {
      const messages = [...iterable];
      return send(messages, () => queue.sendBatch(messages, options));
    },
  };
}

export async function consume(
  batch: MessageBatch,
  meter: Meter,
  consumers: Record<string, Consumer>,
  handler: (tracked: MessageBatch) => Promise<void> | void,
) {
  const decisions = new Map<string, "ack" | "retry">();
  function decide(message: Message, decision: "ack" | "retry") {
    if (!decisions.has(message.id)) decisions.set(message.id, decision);
  }

  const messages = batch.messages.map(
    (message): Message => ({
      id: message.id,
      timestamp: message.timestamp,
      body: message.body,
      attempts: message.attempts,
      ack() {
        message.ack();
        decide(message, "ack");
      },
      retry(options) {
        message.retry(options);
        decide(message, "retry");
      },
    }),
  );
  const chunks = messages.map(({ body }) => units(size(body, meter)));

  function settle(message: Message, operations: number, decision: "ack" | "retry") {
    const { maxRetries = 0, deadLetterQueue } = consumers[batch.queue] ?? {};
    if (decision === "retry" && message.attempts <= maxRetries) return;
    if (decision === "ack" || deadLetterQueue) meter.record("queues.operations", operations);
    const redelivered = decision === "retry" && deadLetterQueue && consumers[deadLetterQueue];
    if (!redelivered) meter.state.pendingMessages = Math.max(0, meter.state.pendingMessages - 1);
  }

  let undecided: "ack" | "retry" = "retry";
  try {
    meter.reserve("queues.operations", sum(chunks));
    await handler({
      queue: batch.queue,
      metadata: batch.metadata,
      messages,
      ackAll() {
        batch.ackAll();
        for (const message of messages) decide(message, "ack");
      },
      retryAll(options) {
        batch.retryAll(options);
        for (const message of messages) decide(message, "retry");
      },
    });
    undecided = "ack";
  } finally {
    for (const [index, message] of messages.entries()) {
      settle(message, chunks[index] ?? 0, decisions.get(message.id) ?? undecided);
    }
  }
}
