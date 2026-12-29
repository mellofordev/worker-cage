import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);

export const wrangler = ["--no-warnings", require.resolve("wrangler")];
export const environment = {
  ...process.env,
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_HIDE_BANNER: "true",
  WRANGLER_LOG: "error",
};

export interface Server {
  url: string;
  running(): boolean;
  close(): Promise<void>;
}

export async function temporary<T>(run: (directory: string) => Promise<T>) {
  const directory = await mkdtemp(join(tmpdir(), "worker-cage-"));
  try {
    return await run(directory);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export function isRunning({ exitCode, signalCode }: ChildProcess) {
  return exitCode === null && signalCode === null;
}

export async function serve(
  child: ChildProcess,
  directory: string,
  ready: Promise<string>,
  timeoutMs: number,
): Promise<Server> {
  const closed = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<never>();
  child.on("error", failed.reject);
  child.once("close", (code) => {
    closed.resolve();
    failed.reject(new Error(`The development server exited with status ${code}.`));
  });

  async function close() {
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 5000);
    await closed.promise;
    clearTimeout(force);
    await rm(directory, { recursive: true, force: true });
  }

  const timer = setTimeout(
    () => failed.reject(new Error("The development server did not start in time.")),
    timeoutMs,
  );
  try {
    const url = await Promise.race([ready, failed.promise]);
    return { url, close, running: () => isRunning(child) };
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
