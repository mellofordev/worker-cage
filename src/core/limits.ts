import {
  gigabyte,
  type Metric,
  metrics,
  million,
  type Plan,
  type Settings,
  type Usage,
} from "./plans.ts";

export const daily: Usage = {
  "workers.requests": 100_000,
  "kv.reads": 100_000,
  "kv.writes": 1_000,
  "kv.deletes": 1_000,
  "kv.lists": 1_000,
  "queues.operations": 10_000,
  "d1.rowsRead": 5 * million,
  "d1.rowsWritten": 100_000,
  "do.requests": 100_000,
  "do.gbSeconds": 13_000,
  "do.rowsRead": 5 * million,
  "do.rowsWritten": 100_000,
};

export const freeCaps: Usage = {
  ...daily,
  "kv.storageBytes": gigabyte,
  "d1.storageBytes": 5 * gigabyte,
  "do.storageBytes": 5 * gigabyte,
};

const free = {
  "workers.cpuMsPerInvocation": 10,
  "workers.internalSubrequests": 1000,
  "workers.externalSubrequests": 50,
  "workers.cacheCalls": 50,
  "kv.operationsPerInvocation": 1000,
  "d1.databaseBytes": 0.5 * gigabyte,
};

export type PlanLimits = typeof free;

const paid: PlanLimits = {
  "workers.cpuMsPerInvocation": 30_000,
  "workers.internalSubrequests": 10_000,
  "workers.externalSubrequests": 10_000,
  "workers.cacheCalls": 1000,
  "kv.operationsPerInvocation": 1000,
  "d1.databaseBytes": 10 * gigabyte,
};

export const planLimits: Record<Plan, PlanLimits> = { free, paid };

export const fixedLimits = {
  "kv.writes.sameKeyPerSecond": 1,
  "r2.classA.sameKeyPerSecond": 1,
  "queues.batchMessages": 100,
  "queues.messageBytes": 128_000,
  "queues.batchBytes": 256_000,
  "queues.messagesPerSecond": 5_000,
  "d1.valueBytes": 2_000_000,
};

export const configurationLimits = {
  free: { variables: 64, crons: 5, databases: 10 },
  paid: { variables: 128, crons: 1000, databases: million },
};
export const variableBytes = 5_000;

export type FixedLimit = keyof typeof fixedLimits;
export type LimitName = Metric | keyof PlanLimits | FixedLimit;
export const limitNames = [
  ...metrics.filter((metric) => metric !== "do.gbSeconds"),
  ...Object.keys(free),
  ...Object.keys(fixedLimits),
] as LimitName[];

export function capFor(settings: Settings, metric: Metric) {
  return settings.limits[metric] ?? (settings.plan === "free" ? freeCaps[metric] : undefined);
}
