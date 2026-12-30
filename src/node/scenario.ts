import { setTimeout } from "node:timers/promises";
import type { Snapshot } from "../core/meter.ts";
import { describeError } from "./errors.ts";
import type { Options } from "./options.ts";
import type { Session } from "./session.ts";

type Test = Extract<Options, { mode: "test" }>;

interface Outcome {
  responses: Record<string, number>;
  requestErrors: string[];
  state: Snapshot;
}

const pollMs = 25;
const requestTimeoutMs = 30_000;

function isBusy({ pendingMessages, pendingTasks }: Snapshot) {
  return pendingMessages > 0 || pendingTasks > 0;
}

async function sendRequests({ url, running }: Pick<Session, "url" | "running">, opts: Test) {
  const responses: Outcome["responses"] = {};
  const requestErrors: string[] = [];
  let next = 0;
  async function send() {
    while (next < opts.requests && running()) {
      const path = opts.path.replaceAll("{i}", String(++next));
      try {
        const response = await fetch(url + path, {
          method: opts.method,
          headers: opts.headers,
          body: opts.body,
          redirect: "manual",
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
        await response.arrayBuffer();
        responses[response.status] = (responses[response.status] ?? 0) + 1;
      } catch (error) {
        requestErrors.push(describeError(error));
        if (error instanceof Error && error.name === "TimeoutError") next = opts.requests;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(opts.concurrency, opts.requests) }, send));
  return { responses, requestErrors };
}

export async function drain(
  snapshot: Session["snapshot"],
  { settleMs, drainTimeoutMs }: Pick<Test, "settleMs" | "drainTimeoutMs">,
) {
  const deadline = Date.now() + settleMs + drainTimeoutMs;
  let previous = "";
  let quietSince = Date.now();
  while (true) {
    const state = await snapshot();
    const current = JSON.stringify(state);
    if (isBusy(state) || current !== previous) quietSince = Date.now();
    else if (Date.now() - quietSince >= settleMs) return state;
    if (Date.now() >= deadline) return state;
    previous = current;
    await setTimeout(pollMs);
  }
}

export async function runTest(worker: Session, opts: Test): Promise<Outcome> {
  const sent = await sendRequests(worker, opts);
  return { ...sent, state: await drain(worker.snapshot, opts) };
}

export function failures(opts: Test, { responses, requestErrors, state }: Outcome) {
  const problems: string[] = [];
  if (requestErrors.length) {
    const reasons = [...new Set(requestErrors)].join(" ");
    problems.push(`${requestErrors.length} request(s) got no complete response: ${reasons}`);
  }
  const hits = Object.keys(state.violations);
  if (hits.some((name) => name !== opts.expectLimit)) problems.push("Unexpected quota violation.");
  if (opts.expectLimit && !hits.includes(opts.expectLimit))
    problems.push(`Expected ${opts.expectLimit} to be reached.`);
  if (state.errors) problems.push("Worker execution failed.");
  if (isBusy(state))
    problems.push(
      `Background work did not finish: ${state.pendingTasks} task(s), ${state.pendingMessages} queue message(s).`,
    );
  for (const metric of state.unavailable) problems.push(`${metric} could not be measured.`);

  let matched = 0;
  for (const [status, count] of Object.entries(responses)) {
    const code = Number(status);
    const ok =
      opts.expectStatus === undefined
        ? (code >= 200 && code < 300) || (code === 429 && opts.expectLimit)
        : code === opts.expectStatus;
    if (ok) matched += count;
  }
  if (matched !== opts.requests)
    problems.push(`Expected HTTP ${opts.expectStatus ?? "2xx"} on all ${opts.requests} requests.`);
  return problems;
}
