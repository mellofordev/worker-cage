import type { Meter } from "../core/meter.ts";
import type { Resources } from "../core/resources.ts";
import type { Env } from "./bindings.ts";
import type { Invocation } from "./invocation.ts";

type Send = (
  this: object,
  endpoint: string,
  query: string | string[],
  params: unknown[],
  ...rest: unknown[]
) => Promise<D1Result | D1Result[]>;

const rowMetrics = ["d1.rowsRead", "d1.rowsWritten"] as const;

function valueBytes(value: unknown) {
  if (typeof value === "string") return new TextEncoder().encode(value).byteLength;
  return Array.isArray(value) ? value.length : 0;
}

// Sessions do not say which database they belong to, so note each one as it is created.
function identifySessions(session: { _send: Send }, databases: [string, D1Database][]) {
  const owners = new WeakMap<object, string>();
  const send = session._send;
  for (const [id, database] of databases) {
    session._send = async function () {
      owners.set(this, id);
      return [];
    };
    database
      .prepare("")
      .run()
      .catch(() => {});
    const withSession = database.withSession.bind(database);
    Object.defineProperty(database, "withSession", {
      value(...args: Parameters<typeof withSession>) {
        const created = withSession(...args);
        owners.set(created, id);
        return created;
      },
    });
  }
  session._send = send;
  return owners;
}

// raw(), first() and exec() discard row counts, so meter the internal request all methods share.
export function meterDatabases(
  env: Env,
  resources: Resources,
  meter: Meter,
  invocation: Invocation,
) {
  const databases = Object.entries(resources.databases).map(
    ([binding, id]): [string, D1Database] => [id, env[binding] as D1Database],
  );
  const [first] = databases;
  if (!first) return;
  const session = Object.getPrototypeOf(first[1].withSession()) as { _send: Send };
  const send = session._send;
  if (typeof send !== "function") {
    meter.markUnavailable(...rowMetrics, "d1.storageBytes");
    meter.warn("This Cloudflare runtime does not expose D1 row counts.");
    return;
  }
  const owners = identifySessions(session, databases);

  function record(database: string, { success, meta }: D1Result) {
    if (!success) return;
    if (typeof meta?.rows_read !== "number" || typeof meta.rows_written !== "number") {
      meter.markUnavailable(...rowMetrics);
      return;
    }
    meter.record("d1.rowsRead", meta.rows_read);
    meter.record("d1.rowsWritten", meta.rows_written);
    if (typeof meta.size_after !== "number") return;
    meter.resize("d1.storageBytes", database, meta.size_after, meta.size_after);
    meter.check("d1.databaseBytes", meta.size_after, resources.limits["d1.databaseBytes"], false);
  }

  session._send = async function (endpoint, query, params, ...rest) {
    invocation.internalSubrequest();
    meter.checkDatabase("d1", [query].flat());
    const values = Array.isArray(query) ? params.flat() : params;
    for (const value of values) meter.checkFixed("d1.valueBytes", valueBytes(value));
    const response = await send.call(this, endpoint, query, params, ...rest);
    for (const result of [response].flat()) record(owners.get(this) ?? "unknown", result);
    return response;
  };
}
