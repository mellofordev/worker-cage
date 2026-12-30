import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { type AddressInfo, createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { environment, isRunning, serve } from "./server.ts";
import { type Entry, stateDirectory, type Target } from "./wrangler.ts";

const pollMs = 100;

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

export async function runVite(
  root: string,
  target: Target,
  entry: Entry,
  port: number | undefined,
  isReady: (url: string) => Promise<boolean>,
) {
  const require = createRequire(join(root, "package.json"));
  const vite = resolve(dirname(require.resolve("vite/package.json")), "bin/vite.js");
  const listen = port || (await freePort());
  const url = `http://127.0.0.1:${listen}`;
  const child = spawn(
    "node",
    [vite, "dev", "--host", "127.0.0.1", "--port", String(listen), "--strictPort"],
    {
      cwd: root,
      env: {
        ...environment,
        ...(target.env ? { CLOUDFLARE_ENV: target.env } : {}),
        WORKER_CAGE: JSON.stringify({
          configPath: target.path,
          state: stateDirectory(target.directory),
          main: entry.script,
          flags: entry.flags,
        }),
      },
      signal: target.signal,
      stdio: ["ignore", 2, "inherit"],
    },
  );

  async function ready() {
    while (isRunning(child) && !(await isReady(url))) await setTimeout(pollMs);
    return url;
  }
  return serve(child, target.directory, ready(), 60_000);
}
