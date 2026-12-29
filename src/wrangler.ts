import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import type { Unstable_Config } from "wrangler";
import { environment, serve, wrangler } from "./server.ts";

export interface Target {
  path: string;
  directory: string;
  env?: string;
  signal?: AbortSignal;
}

export interface Entry {
  script: string;
  flags: string[];
}

export function stateDirectory(directory: string) {
  return join(directory, "state");
}

function sharedArgs({ path, directory, env }: Target) {
  return [
    "--config",
    path,
    "--local",
    "--persist-to",
    stateDirectory(directory),
    ...(env ? ["--env", env] : []),
  ];
}

export async function migrate(project: Unstable_Config, target: Target) {
  const cwd = dirname(target.path);
  for (const { binding, migrations_dir } of project.d1_databases) {
    if (!existsSync(resolve(cwd, migrations_dir ?? "migrations"))) continue;
    const child = spawn(
      "node",
      [...wrangler, "d1", "migrations", "apply", binding, ...sharedArgs(target)],
      {
        cwd,
        env: environment,
        signal: target.signal,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const [stdout, stderr, [code]] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      once(child, "close"),
    ]);
    if (code !== 0) throw new Error(`D1 migrations failed for ${binding}.\n${stdout}${stderr}`);
  }
}

export function runWrangler(target: Target, entry: Entry, port = 0) {
  const ready = Promise.withResolvers<string>();
  const child = spawn(
    "node",
    [
      ...wrangler,
      "dev",
      entry.script,
      ...sharedArgs(target),
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--local-protocol",
      "http",
      "--inspector-port",
      "0",
      "--show-interactive-dev-session=false",
      ...entry.flags.flatMap((flag) => ["--compatibility-flags", flag]),
    ],
    {
      cwd: dirname(target.path),
      env: {
        ...environment,
        X_LOCAL_EXPLORER: "false",
        X_LOCAL_OBSERVABILITY: "false",
      },
      signal: target.signal,
      stdio: ["ignore", 2, "inherit", "ipc"],
    },
  );
  child.on("message", (data) => {
    if (typeof data !== "string") return;
    const message = JSON.parse(data);
    if (message.event === "DEV_SERVER_READY") ready.resolve(`http://127.0.0.1:${message.port}`);
  });
  return serve(child, target.directory, ready.promise, 30_000);
}
