import type { Unstable_Config } from "wrangler";
import { configurationLimits, type PlanLimits, planLimits, variableBytes } from "./limits.ts";
import type { Plan, Settings } from "./plans.ts";

export interface Consumer {
  maxRetries: number;
  deadLetterQueue?: string;
}

export interface Resources {
  services: string[];
  kv: Record<string, string>;
  r2: Record<string, string>;
  queues: Record<string, string>;
  consumers: Record<string, Consumer>;
  databases: Record<string, string>;
  objects: Record<string, string>;
  limits: PlanLimits;
  warnings: string[];
}

export interface InstallOptions {
  settings: Settings;
  resources: Resources;
  allowOutbound: boolean;
}

// Miniflare retries twice by default. Cloudflare documents three.
const localDefaultRetries = 2;

const unmetered = [
  "agent_memory",
  "ai",
  "ai_search",
  "ai_search_namespaces",
  "analytics_engine_datasets",
  "artifacts",
  "browser",
  "dispatch_namespaces",
  "images",
  "media",
  "mtls_certificates",
  "pipelines",
  "ratelimits",
  "secrets_store_secrets",
  "send_email",
  "stream",
  "vectorize",
  "vpc_networks",
  "vpc_services",
  "worker_loaders",
  "workflows",
] as const satisfies (keyof Unstable_Config)[];

type SupportedConfig = Unstable_Config & { main: string };

export function assertSupported(config: Unstable_Config): asserts config is SupportedConfig {
  if (!config.main || config.no_bundle || config.build.command) {
    throw new Error("Provide a Wrangler config with a main module and standard Wrangler bundling.");
  }
  const unsupported = Object.entries({
    site: config.site,
    services: config.services?.length,
    hyperdrive: config.hyperdrive.length,
    containers: config.containers?.length,
    "unsafe.bindings": config.unsafe.bindings?.length,
    "durable_objects.script_name": config.durable_objects.bindings.some((b) => b.script_name),
  }).flatMap(([name, present]) => (present ? [name] : []));
  if (unsupported.length) {
    throw new Error(`Managed mode does not support ${unsupported.join(", ")}. Use observe.`);
  }
  assertLimits(config);
}

const limitSettings = ["cpu_ms", "subrequests"] as const;

function assertLimits({ limits }: Unstable_Config) {
  for (const name of limitSettings) {
    const value = limits?.[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new Error(`limits.${name} must be a whole number of at least 0, but got ${value}.`);
    }
  }
}

function limitsFor({ limits }: Unstable_Config, plan: Plan): PlanLimits {
  const defaults = planLimits[plan];
  if (plan === "free") return defaults;
  return {
    ...defaults,
    "workers.cpuMsPerInvocation": limits?.cpu_ms ?? defaults["workers.cpuMsPerInvocation"],
    "workers.internalSubrequests": limits?.subrequests ?? defaults["workers.internalSubrequests"],
    "workers.externalSubrequests": limits?.subrequests ?? defaults["workers.externalSubrequests"],
  };
}

function configurationWarnings(config: Unstable_Config, plan: Plan) {
  const allowed = configurationLimits[plan];
  const vars = Object.entries(config.vars);
  const counts: [string, number, number][] = [
    ["environment variables", vars.length, allowed.variables],
    ["cron triggers", config.triggers.crons?.length ?? 0, allowed.crons],
    ["D1 databases", config.d1_databases.length, allowed.databases],
  ];
  const warnings = counts
    .filter(([, count, limit]) => count > limit)
    .map(([name, count, limit]) => `${count} ${name} exceed the ${plan} plan limit of ${limit}.`);
  for (const [name, value] of vars) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (Buffer.byteLength(text) > variableBytes)
      warnings.push(`Variable ${name} exceeds the ${variableBytes / 1000} KB limit.`);
  }
  const unknown = Object.keys(config.limits ?? {}).filter(
    (name) => !limitSettings.some((known) => known === name),
  );
  if (unknown.length) warnings.push(`Unknown limits settings ignored: ${unknown.join(", ")}.`);
  return warnings;
}

function isConfigured(value: unknown) {
  return Array.isArray(value) ? value.length > 0 : value !== undefined;
}

export function resourcesFor(config: SupportedConfig, plan: Plan): Resources {
  const kv = Object.fromEntries(config.kv_namespaces.map((b) => [b.binding, b.id ?? b.binding]));
  const r2 = Object.fromEntries(
    config.r2_buckets.map((b) => [b.binding, b.bucket_name ?? b.binding]),
  );
  const queues = Object.fromEntries(
    (config.queues.producers ?? []).map((b) => [b.binding, b.queue ?? b.binding]),
  );
  const consumers = Object.fromEntries(
    (config.queues.consumers ?? []).map((c) => [
      c.queue,
      { maxRetries: c.max_retries ?? localDefaultRetries, deadLetterQueue: c.dead_letter_queue },
    ]),
  );
  const databases = Object.fromEntries(
    config.d1_databases.map((b) => [b.binding, b.database_id ?? b.binding]),
  );
  const objects = Object.fromEntries(
    config.durable_objects.bindings.map((b) => [b.name, b.class_name]),
  );

  const warnings = configurationWarnings(config, plan);
  for (const name of Object.values(queues)) {
    if (!(name in consumers))
      warnings.push(`Queue ${name} has no consumer in this Worker. Only its sends are counted.`);
  }
  const ignored = unmetered.filter((name) => isConfigured(config[name]));
  if (ignored.length) {
    warnings.push(`Not metered: ${ignored.join(", ")}. Remote-only bindings fail when called.`);
  }

  const bound = {
    workers: true,
    kv: Object.keys(kv).length,
    queues: Object.keys(queues).length || Object.keys(consumers).length,
    r2: Object.keys(r2).length,
    d1: Object.keys(databases).length,
    do: Object.keys(objects).length,
  };
  return {
    services: Object.entries(bound).flatMap(([name, present]) => (present ? [name] : [])),
    kv,
    r2,
    queues,
    consumers,
    databases,
    objects,
    limits: limitsFor(config, plan),
    warnings,
  };
}
