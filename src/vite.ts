import process from "node:process";

interface PluginOptions {
  config?: unknown;
  auxiliaryWorkers?: unknown[];
}

interface WorkerConfig {
  main?: string;
  compatibility_flags?: string[];
}

/** Wraps the `cloudflare()` plugin options. Has no effect unless the Worker Cage CLI started Vite. */
export function workerCage<Options extends object>(options?: Options): Options;
export function workerCage(options: PluginOptions = {}) {
  const session = process.env.WORKER_CAGE;
  if (!session) return options;
  if (options.config || options.auxiliaryWorkers?.length) {
    throw new Error(
      "Worker Cage reads bindings from the Wrangler configuration. Remove the `config` and `auxiliaryWorkers` plugin options to use it.",
    );
  }
  const { configPath, state, main, flags } = JSON.parse(session);
  return {
    ...options,
    configPath,
    persistState: { path: state },
    remoteBindings: false,
    inspectorPort: false,
    config(worker: WorkerConfig) {
      worker.main = main;
      worker.compatibility_flags = flags;
    },
  };
}
