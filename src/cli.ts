#!/usr/bin/env node
import { emptySnapshot } from "./core/meter.ts";
import { metrics } from "./core/plans.ts";
import { dev } from "./node/dev.ts";
import { describeError } from "./node/errors.ts";
import { observe } from "./node/observe.ts";
import { type Options, options } from "./node/options.ts";
import { printReport, report } from "./node/report.ts";
import { failures, runTest } from "./node/scenario.ts";
import { startWorker } from "./node/session.ts";

const help = `Worker Cage — local Cloudflare Worker limits and cost estimates

  worker-cage dev       [-c wrangler.jsonc] [--port 8787]
  worker-cage test      [-c wrangler.jsonc] [--path /] [--requests 1] [--concurrency 1]
  worker-cage observe   [--url http://127.0.0.1:8787] [--worker name] [--seconds N]
  worker-cage estimate  --usage meter=count [--usage meter=count ...]

All commands
  --plan free|paid          Defaults to free
  --used meter=count        Starting account usage, repeatable
  --json                    Machine-readable report

dev / test / observe
  --cpu-ms N                Assume N CPU milliseconds per invocation
  --monthly-requests N      Project the sample to N HTTP requests per month

dev / test
  --config, -c FILE         Project's Wrangler configuration
  --env NAME                Wrangler environment
  --vite DIR                Run the Vite project in DIR instead of wrangler dev
  --allow-outbound          Permit global fetch to reach other servers
  --limit meter=count       Override a hard cap for this run, repeatable

test
  --method METHOD           Defaults to GET, or POST with --body
  --body TEXT               Request body
  --header 'Name: value'    Request header, repeatable
  --settle-ms N             Quiet time required after background work ends (default 100)
  --drain-timeout-ms N      Longest wait for background work (default 30000)
  --expect-status CODE      Require this HTTP status on every request
  --expect-limit METER      Require this limit and no other limit

Storage meters are in bytes and accept KB, MB or GB, as in --used kv.storageBytes=900MB.
Use {i} in --path for a unique request number. Example
  worker-cage test -c examples/worker/wrangler.jsonc --path /orders --method POST

Meters for estimate
  ${metrics.join(", ")}`;

async function main(opts: Options, stop: AbortSignal) {
  const { mode, settings, json, monthlyRequests } = opts;
  if (mode === "estimate") {
    const state = emptySnapshot(settings.used);
    state.usage = opts.usage;
    printReport(report(mode, settings, state), json);
    return;
  }
  if (mode === "observe") {
    const since = opts.seconds ? Date.now() - opts.seconds * 1000 : 0;
    const state = await observe(opts.url, since, opts.worker);
    state.used = settings.used;
    printReport(report(mode, settings, state, monthlyRequests), json);
    return;
  }

  const worker = await startWorker({ ...opts, signal: stop });
  try {
    if (mode === "dev") return await dev(worker, opts, stop);
    const outcome = await runTest(worker, opts);
    const result = report(mode, settings, outcome.state, monthlyRequests);
    const problems = failures(opts, outcome);
    if (monthlyRequests && !result.projection) problems.push("Monthly projection unavailable.");
    printReport({ ...result, failures: problems }, json);
    if (problems.length) {
      if (!json) console.error(problems.join("\n"));
      process.exitCode = 1;
    }
  } finally {
    await worker.close();
  }
}

const stop = new AbortController();
process.once("SIGINT", () => stop.abort(130));
process.once("SIGTERM", () => stop.abort(143));

try {
  process.env.WRANGLER_LOG = "error";
  const opts = options(process.argv.slice(2));
  if (opts) await main(opts, stop.signal);
  else console.log(help);
} catch (error) {
  if (stop.signal.aborted) process.exitCode = stop.signal.reason;
  else {
    console.error(`Worker Cage: ${describeError(error)}`);
    process.exitCode = 2;
  }
}
