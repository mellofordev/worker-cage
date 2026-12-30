import { parseArgs } from "node:util";
import { type LimitName, limitNames } from "../core/limits.ts";
import {
  isStorage,
  type Metric,
  metrics,
  prices,
  type Settings,
  type Usage,
} from "../core/plans.ts";

const text = { type: "string" } as const;
const list = { ...text, multiple: true } as const;
const flag = { type: "boolean" } as const;

function integer(name: string, input: string, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(input);
  if (!/^\d+$/.test(input) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} requires an integer between ${min} and ${max}.`);
  }
  return n;
}

const byteUnits: Record<string, number> = { KB: 1e3, MB: 1e6, GB: 1e9 };

function amount(metric: string, input: string) {
  const [, digits = input, unit = ""] =
    /^(\d+)(KB|MB|GB)$/.exec(isStorage(metric) ? input : "") ?? [];
  return integer(metric, String(integer(metric, digits) * (byteUnits[unit] ?? 1)));
}

function assignments(values: string[] = []): Usage {
  const usage: Usage = {};
  for (const pair of values) {
    const [name, count, extra] = pair.split("=");
    if (!name || count === undefined || extra !== undefined || !Object.hasOwn(prices, name)) {
      throw new Error(
        `Invalid meter assignment "${pair}". Use meter=count. Meters: ${metrics.join(", ")}`,
      );
    }
    if (Object.hasOwn(usage, name)) throw new Error(`Repeated meter: ${name}`);
    usage[name as Metric] = amount(name, count);
  }
  return usage;
}

function expectedLimit(input: string | undefined): LimitName | undefined {
  if (input === undefined) return;
  const limit = limitNames.find((name) => name === input);
  if (!limit)
    throw new Error(`Unknown --expect-limit "${input}". Limits: ${limitNames.join(", ")}`);
  return limit;
}

export function options(args: string[]) {
  const { values: v, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { ...flag, short: "h" },
      json: flag,
      plan: text,
      config: { ...text, short: "c" },
      env: text,
      vite: text,
      "allow-outbound": flag,
      port: text,
      used: list,
      limit: list,
      usage: list,
      "monthly-requests": text,
      "cpu-ms": text,
      path: text,
      method: text,
      body: text,
      header: list,
      requests: text,
      concurrency: text,
      "settle-ms": text,
      "drain-timeout-ms": text,
      "expect-limit": text,
      "expect-status": text,
      url: text,
      seconds: text,
      worker: text,
    },
  });
  const [mode] = positionals;
  if (v.help || !mode) return;
  if (
    positionals.length !== 1 ||
    (mode !== "test" && mode !== "dev" && mode !== "observe" && mode !== "estimate")
  ) {
    throw new Error("Choose dev, test, observe or estimate. See --help.");
  }
  const plan = v.plan ?? "free";
  if (plan !== "free" && plan !== "paid") throw new Error("--plan must be free or paid.");
  const shared = ["json", "plan", "used"];
  const managed = [
    "config",
    "env",
    "vite",
    "allow-outbound",
    "limit",
    "cpu-ms",
    "monthly-requests",
  ];
  const allowed = {
    estimate: ["usage"],
    dev: [...managed, "port"],
    test: [
      ...managed,
      "path",
      "method",
      "body",
      "header",
      "requests",
      "concurrency",
      "settle-ms",
      "drain-timeout-ms",
      "expect-limit",
      "expect-status",
    ],
    observe: ["url", "worker", "seconds", "cpu-ms", "monthly-requests"],
  };
  for (const key of Object.keys(v)) {
    if (!shared.includes(key) && !allowed[mode].includes(key))
      throw new Error(`--${key} does not apply to ${mode}.`);
  }

  const settings: Settings = {
    plan,
    used: assignments(v.used),
    limits: assignments(v.limit),
    cpuMs: v["cpu-ms"] === undefined ? undefined : integer("--cpu-ms", v["cpu-ms"]),
  };
  for (const name of Object.keys(settings.limits)) {
    if (name === "do.gbSeconds") {
      throw new Error(`${name} can be estimated but cannot be enforced.`);
    }
    if (name === "workers.cpuMs" && settings.cpuMs === undefined) {
      throw new Error("--limit workers.cpuMs requires --cpu-ms.");
    }
  }
  const monthly = v["monthly-requests"];
  const monthlyRequests =
    monthly === undefined ? undefined : integer("--monthly-requests", monthly, 1);
  const common = { json: v.json ?? false, settings, monthlyRequests };
  if (mode === "estimate") {
    if (!v.usage) throw new Error("Supply at least one --usage meter=count.");
    return { ...common, mode, usage: assignments(v.usage) } as const;
  }
  if (mode === "observe") {
    const seconds = v.seconds === undefined ? undefined : integer("--seconds", v.seconds, 1);
    return {
      ...common,
      mode,
      seconds,
      worker: v.worker,
      url: v.url ?? "http://127.0.0.1:8787",
    } as const;
  }
  const launch = {
    ...common,
    config: v.config,
    env: v.env,
    vite: v.vite,
    allowOutbound: v["allow-outbound"] ?? false,
  };
  if (mode === "dev")
    return { ...launch, mode, port: integer("--port", v.port ?? "8787", 0, 65535) } as const;

  const path = v.path ?? "/";
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("\\") ||
    /[\r\n\t]/.test(path)
  ) {
    throw new Error("--path must be a local path beginning with a single /.");
  }
  const method = (v.method ?? (v.body === undefined ? "GET" : "POST")).toUpperCase();
  if (v.body && ["GET", "HEAD"].includes(method)) throw new Error(`${method} cannot have a body.`);
  const headers = new Headers();
  for (const header of v.header ?? []) {
    const index = header.indexOf(":");
    if (index < 1) throw new Error("Use --header 'Name: value'.");
    headers.append(header.slice(0, index), header.slice(index + 1).trim());
  }
  return {
    ...launch,
    mode,
    path,
    method,
    headers,
    body: v.body,
    requests: integer("--requests", v.requests ?? "1", 1),
    concurrency: integer("--concurrency", v.concurrency ?? "1", 1, 256),
    settleMs: integer("--settle-ms", v["settle-ms"] ?? "100", 0, 60_000),
    drainTimeoutMs: integer("--drain-timeout-ms", v["drain-timeout-ms"] ?? "30000", 0, 600_000),
    expectLimit: expectedLimit(v["expect-limit"]),
    expectStatus:
      v["expect-status"] === undefined
        ? undefined
        : integer("--expect-status", v["expect-status"], 100, 599),
  } as const;
}

export type Options = NonNullable<ReturnType<typeof options>>;
