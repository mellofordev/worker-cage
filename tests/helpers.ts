import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Settings } from "../src/core/plans.ts";
import { drain } from "../src/node/scenario.ts";
import { type Session, startWorker } from "../src/node/session.ts";

process.env.WRANGLER_LOG = "error";

export const timeout = 30_000;
export const exampleConfig = resolve(import.meta.dir, "../examples/worker/wrangler.jsonc");
export const servicesConfig = resolve(import.meta.dir, "fixtures/services/wrangler.jsonc");

export const viteProject = resolve(import.meta.dir, "fixtures/vite");

export function settled({ snapshot }: Session) {
  return drain(snapshot, { settleMs: 100, drainTimeoutMs: 15_000 });
}

export async function call({ url }: Session, route: string) {
  const response = await fetch(`${url}/api/${route}`);
  return { limit: response.headers.get("x-worker-cage-limit"), body: await response.text() };
}

export async function session(
  config: string,
  settings: Partial<Settings>,
  run: (worker: Session) => Promise<void>,
  launch: { vite?: string; allowOutbound?: boolean } = {},
) {
  const worker = await startWorker({
    ...launch,
    config,
    settings: { plan: "free", used: {}, limits: {}, ...settings },
  });
  try {
    await run(worker);
  } finally {
    await worker.close();
  }
}

export function runCli(args: string[], env: Record<string, string> = {}) {
  return Bun.spawn(["node", "src/cli.ts", ...args], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

export async function temporaryDirectory<T>(run: (directory: string) => Promise<T>) {
  const directory = await mkdtemp(join(tmpdir(), "cage-test-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function plainServer(
  command: string[],
  cwd: string,
  run: (url: string) => Promise<void>,
) {
  const child = Bun.spawn(["node", ...command], {
    cwd,
    env: {
      ...process.env,
      NO_COLOR: "1",
      WRANGLER_LOG: "log",
      WRANGLER_SEND_METRICS: "false",
      X_LOCAL_EXPLORER: "true",
      X_LOCAL_OBSERVABILITY: "true",
    },
    stdout: "pipe",
    stderr: "ignore",
  });
  const ready = Promise.withResolvers<string>();
  async function readOutput() {
    const decoder = new TextDecoder();
    let output = "";
    for await (const chunk of child.stdout) {
      output += decoder.decode(chunk);
      const url = /http:\/\/127\.0\.0\.1:\d+/.exec(output)?.[0];
      if (url) ready.resolve(url);
    }
    ready.reject(new Error(output));
  }
  void readOutput();
  try {
    await run(await ready.promise);
  } finally {
    child.kill("SIGTERM");
    await child.exited;
  }
}
