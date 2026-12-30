import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Unstable_Config } from "wrangler";
import type { Snapshot } from "../core/meter.ts";
import type { Settings } from "../core/plans.ts";
import type { InstallOptions } from "../core/resources.ts";
import { assertSupported, resourcesFor } from "./config.ts";
import { temporary } from "./server.ts";
import { runVite } from "./vite-server.ts";
import { migrate, runWrangler } from "./wrangler.ts";

interface Launch {
  config?: string;
  env?: string;
  vite?: string;
  port?: number;
  allowOutbound?: boolean;
  settings: Settings;
  signal?: AbortSignal;
}

export const snapshotTimeoutMs = 5000;

class NotInstrumentedError extends Error {
  constructor() {
    super(
      "The server is not running through Worker Cage. In a Vite project, wrap the plugin options as cloudflare(workerCage({ ... })).",
    );
  }
}

async function writeEntry(directory: string, main: string, token: string, options: InstallOptions) {
  const runtime = JSON.stringify(join(import.meta.dirname, "../worker/install"));
  const application = JSON.stringify(main);
  const objects = [...new Set(Object.values(options.resources.objects))];
  const script = join(directory, "entry.ts");
  await writeFile(
    join(directory, "setup.ts"),
    `import { install } from ${runtime};
export const cage = install(${JSON.stringify(options)});
`,
  );
  await writeFile(
    script,
    `import { cage } from "./setup.ts";
import * as application from ${application};
export * from ${application};
export default cage.instrument(application.default, "${token}");
${objects.map((name) => `export const ${name} = cage.object(application.${name});\n`).join("")}`,
  );
  return script;
}

// Requests matching no run_worker_first pattern can be answered by static assets instead.
function controlPath({ assets }: Unstable_Config) {
  const patterns = Array.isArray(assets?.run_worker_first) ? assets.run_worker_first : [];
  const pattern = patterns.find((candidate) => !candidate.startsWith("!")) ?? "/*";
  return pattern.replaceAll("*", "__worker_cage");
}

function compatibilityFlags({ compatibility_flags: flags }: Unstable_Config) {
  const supported = flags.includes("nodejs_compat") || flags.includes("nodejs_als");
  return supported ? flags : [...flags, "nodejs_als"];
}

function findConfig(config: string | undefined, vite: string | undefined) {
  if (config) return resolve(config);
  if (!vite) return;
  return ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]
    .map((name) => resolve(vite, name))
    .find((path) => existsSync(path));
}

export async function startWorker(launch: Launch) {
  const { env, vite, port, settings, signal, allowOutbound = false } = launch;
  const { unstable_readConfig } = await import("wrangler");
  const project = unstable_readConfig({ config: findConfig(launch.config, vite), env });
  const { configPath: path } = project;
  if (!path) throw new Error("Wrangler configuration not found. Use --config <file>.");
  assertSupported(project);
  const { main } = project;
  const resources = resourcesFor(project, settings.plan);
  const token = crypto.randomUUID();

  async function read(url: string): Promise<Snapshot> {
    const response = await fetch(url + controlPath(project), {
      headers: { "x-worker-cage": token },
      redirect: "error",
      signal: AbortSignal.timeout(snapshotTimeoutMs),
    });
    if (response.status >= 500)
      throw new Error(`Could not read Worker usage (HTTP ${response.status}).`);
    if (!response.headers.has("x-worker-cage")) throw new NotInstrumentedError();
    return response.json() as Promise<Snapshot>;
  }

  return temporary(async (directory) => {
    const target = { path, directory, env, signal };
    await migrate(project, target);
    const options = { settings, resources, allowOutbound };
    const entry = {
      script: await writeEntry(directory, main, token, options),
      flags: compatibilityFlags(project),
    };
    const server = vite
      ? await runVite(resolve(vite), target, entry, port, (url) =>
          read(url).then(
            () => true,
            (error) => {
              if (error instanceof NotInstrumentedError) throw error;
              return false;
            },
          ),
        )
      : await runWrangler(target, entry, port);
    const snapshot = () => read(server.url);
    try {
      await snapshot();
      return { ...server, snapshot };
    } catch (error) {
      await server.close();
      throw error;
    }
  });
}

export type Session = Awaited<ReturnType<typeof startWorker>>;
