import type { Meter } from "../core/meter.ts";

const tracked = new WeakSet<object>();

export function trackBackground(ctx: Pick<ExecutionContext, "waitUntil">, meter: Meter) {
  if (tracked.has(ctx)) return;
  tracked.add(ctx);
  const waitUntil = ctx.waitUntil.bind(ctx);
  Object.defineProperty(ctx, "waitUntil", {
    value(promise: Promise<unknown>) {
      meter.state.pendingTasks++;
      waitUntil(promise);
      waitUntil(
        Promise.resolve(promise)
          .catch((error) => meter.fail(error))
          .finally(() => meter.state.pendingTasks--),
      );
    },
  });
}
