import { env as imported } from "cloudflare:workers";
import { Meter, quotaViolation } from "../core/meter.ts";
import type { InstallOptions } from "../core/resources.ts";
import { trackBackground } from "./background.ts";
import { type Env, meterBindings } from "./bindings.ts";
import { meterDatabases } from "./d1.ts";
import { Invocation } from "./invocation.ts";
import { meterObject } from "./objects.ts";
import { consume } from "./queues.ts";

interface Session {
  meter: Meter;
  invocation: Invocation;
  metered: WeakSet<Env>;
}

declare global {
  var workerCage: Session | undefined;
}

function meterGlobals(invocation: Invocation, allowOutbound: boolean) {
  const outbound = globalThis.fetch;
  globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
    if (!allowOutbound)
      throw new Error("Worker Cage blocked an outbound fetch. Pass --allow-outbound to permit it.");
    invocation.externalSubrequest();
    return outbound(...args);
  };
  const cache = Cache.prototype;
  const { match, put, delete: remove } = cache;
  cache.match = async function (...args) {
    invocation.cacheCall();
    return match.apply(this, args);
  };
  cache.put = async function (...args) {
    invocation.cacheCall();
    return put.apply(this, args);
  };
  cache.delete = async function (...args) {
    invocation.cacheCall();
    return remove.apply(this, args);
  };
}

function createSession(env: Env, { settings, resources, allowOutbound }: InstallOptions): Session {
  const meter = new Meter(settings);
  meter.state.services = resources.services;
  meter.state.warnings = resources.warnings;
  const invocation = new Invocation(meter, resources.limits);
  meterGlobals(invocation, allowOutbound);
  meterDatabases(env, resources, meter, invocation);
  return { meter, invocation, metered: new WeakSet() };
}

// Runs before the application's modules so bindings captured during initialization are metered too.
// A Vite reload runs it again in the same isolate, where counters and patched globals must survive.
export function install(options: InstallOptions) {
  const env = imported as Env;
  const { settings, resources } = options;
  globalThis.workerCage ??= createSession(env, options);
  const { meter, invocation, metered } = globalThis.workerCage;
  if (!metered.has(env)) {
    metered.add(env);
    meterBindings(env, resources, meter, invocation);
  }

  function invoke<T>(ctx: ExecutionContext, run: () => T): T {
    meter.reserve("workers.requests");
    if (settings.cpuMs !== undefined) {
      meter.check(
        "workers.cpuMsPerInvocation",
        settings.cpuMs,
        resources.limits["workers.cpuMsPerInvocation"],
      );
      meter.reserve("workers.cpuMs", settings.cpuMs);
    }
    trackBackground(ctx, meter);
    return invocation.run(run);
  }

  async function observeFailure<T>(run: () => T | Promise<T>) {
    try {
      return await run();
    } catch (error) {
      meter.fail(error);
      throw error;
    }
  }

  function instrument(handler: ExportedHandler<Env>, token: string): ExportedHandler<Env> {
    const { fetch, queue, scheduled } = handler ?? {};
    if (typeof fetch !== "function") {
      throw new Error("Worker Cage requires a module Worker with a default fetch handler.");
    }
    const worker: ExportedHandler<Env> = {
      ...handler,
      async fetch(request, _env, ctx) {
        if (request.headers.get("x-worker-cage") === token)
          return Response.json(meter.snapshot(), { headers: { "x-worker-cage": "snapshot" } });
        let response: Response;
        try {
          response = await observeFailure(() =>
            invoke(ctx, () => fetch.call(handler, request, env, ctx)),
          );
        } catch (error) {
          const violation = quotaViolation(error);
          if (!violation) throw error;
          response = Response.json(violation, {
            status: 429,
            headers: { "x-worker-cage-limit": violation.metric },
          });
        }
        const { statuses } = meter.state;
        statuses[response.status] = (statuses[response.status] ?? 0) + 1;
        return response;
      },
    };
    if (queue) {
      worker.queue = (batch, _env, ctx) =>
        observeFailure(() =>
          consume(batch, meter, resources.consumers, (tracked) =>
            invoke(ctx, () => queue.call(handler, tracked, env, ctx)),
          ),
        );
    }
    if (scheduled) {
      worker.scheduled = (event, _env, ctx) =>
        observeFailure(() => invoke(ctx, () => scheduled.call(handler, event, env, ctx)));
    }
    return worker;
  }

  return {
    instrument,
    object: (Application: Parameters<typeof meterObject>[0]) =>
      meterObject(Application, env, meter, (ctx) => trackBackground(ctx, meter)),
  };
}
