import { setTimeout } from "node:timers/promises";
import { describeError } from "./errors.ts";
import type { Options } from "./options.ts";
import { printReport, report } from "./report.ts";
import type { Session } from "./session.ts";

type Dev = Extract<Options, { mode: "dev" }>;

const pollMs = 750;
const failedReadsBeforeWarning = 3;

export async function dev(worker: Session, opts: Dev, stop: AbortSignal) {
  console.error(`Worker Cage · ${opts.settings.plan} · ${worker.url}   Ctrl+C to stop`);
  let previous = "";
  let failedReads = 0;
  while (worker.running()) {
    const state = await worker.snapshot().catch((error) => {
      if (++failedReads === failedReadsBeforeWarning)
        console.error(`Worker Cage: Usage is not updating. ${describeError(error)}`);
      return undefined;
    });
    if (state) failedReads = 0;
    const key = JSON.stringify(state);
    if (state && key !== previous) {
      printReport(report("dev", opts.settings, state, opts.monthlyRequests), opts.json);
      previous = key;
    }
    await setTimeout(pollMs);
  }
  if (!stop.aborted) throw new Error(`${opts.vite ? "Vite" : "Wrangler"} stopped unexpectedly.`);
}
