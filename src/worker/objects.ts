import type { Meter } from "../core/meter.ts";
import type { Env } from "./bindings.ts";

type ObjectClass = new (ctx: DurableObjectState, env: unknown) => DurableObject;
type StorageMethod = (this: DurableObjectStorage, ...args: unknown[]) => Promise<unknown>;

const incomingMessagesPerRequest = 20;
const objectIds = new WeakMap<object, string>();
let patched = false;

function keys(input: unknown) {
  if (Array.isArray(input)) return input.length;
  return typeof input === "object" && input !== null ? Object.keys(input).length : 1;
}

const storageRows = {
  get: ["do.rowsRead", keys],
  list: [
    "do.rowsRead",
    (_input: unknown, result: unknown) => (result as Map<string, unknown>).size,
  ],
  put: ["do.rowsWritten", keys],
  delete: ["do.rowsWritten", keys],
  deleteAll: ["do.rowsWritten", () => 0],
  setAlarm: ["do.rowsWritten", () => 1],
} as const;

function meterStorage({ id, storage }: DurableObjectState, meter: Meter) {
  let sql: SqlStorage;
  try {
    sql = storage.sql;
    void sql.databaseSize;
  } catch {
    meter.markUnavailable("do.rowsRead", "do.rowsWritten", "do.storageBytes");
    meter.warn("Durable Objects without SQLite storage are not measured.");
    return;
  }
  objectIds.set(sql, id.toString());
  if (patched) return;
  patched = true;

  function resize(target: SqlStorage) {
    meter.resize("do.storageBytes", objectIds.get(target) ?? "unknown", target.databaseSize);
  }

  const sqlPrototype: SqlStorage = Object.getPrototypeOf(sql);
  const exec = sqlPrototype.exec;
  sqlPrototype.exec = function (query, ...bindings) {
    if (query.includes("__miniflare_")) return exec.call(this, query, ...bindings) as never;
    meter.checkDatabase("do", [query]);
    const cursor = exec.call(this, query, ...bindings);
    // The cursor counts rows as it is read, which normally finishes in the same tick.
    queueMicrotask(() => {
      meter.record("do.rowsRead", cursor.rowsRead);
      meter.record("do.rowsWritten", cursor.rowsWritten);
      resize(this);
    });
    return cursor as never;
  };

  const storagePrototype: Record<string, StorageMethod> = Object.getPrototypeOf(storage);
  for (const [name, [metric, count]] of Object.entries(storageRows)) {
    const method = storagePrototype[name];
    if (!method) continue;
    storagePrototype[name] = function (...args) {
      meter.checkDatabase("do", []);
      return method.apply(this, args).then((result) => {
        meter.record(metric, count(args[0], result));
        resize(this.sql);
        return result;
      });
    };
  }
}

export function meterObject(
  Application: ObjectClass,
  env: Env,
  meter: Meter,
  track: (ctx: DurableObjectState) => void,
) {
  class Metered extends Application {
    constructor(ctx: DurableObjectState) {
      meterStorage(ctx, meter);
      track(ctx);
      super(ctx, env);
    }
  }
  const { alarm, webSocketMessage } = Application.prototype as DurableObject;
  if (alarm) {
    Metered.prototype.alarm = async function (info) {
      try {
        meter.reserve("do.requests");
        await alarm.call(this, info);
      } catch (error) {
        meter.fail(error);
        throw error;
      }
    };
  }
  if (webSocketMessage) {
    let received = 0;
    Metered.prototype.webSocketMessage = function (socket, message) {
      if (received++ % incomingMessagesPerRequest === 0) meter.reserve("do.requests");
      return webSocketMessage.call(this, socket, message);
    };
  }
  Object.defineProperty(Metered, "name", { value: Application.name });
  return Metered;
}
