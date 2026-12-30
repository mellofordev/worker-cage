export type Plan = "free" | "paid";

export const pricingDate = "2026-12-29";
export const million = 1_000_000;
export const gigabyte = 1_000_000_000;

interface Price {
  included: number;
  dollars: number;
  unit: number;
  roundUp?: boolean;
}

function perMillion(included: number, dollars: number, roundUp = false): Price {
  return { included, dollars, unit: million, roundUp };
}

function perGigabyte(included: number, dollars: number, roundUp = false): Price {
  return { included: included * gigabyte, dollars, unit: gigabyte, roundUp };
}

export const prices = {
  "workers.requests": perMillion(10 * million, 0.3),
  "workers.cpuMs": perMillion(30 * million, 0.02),
  "kv.reads": perMillion(10 * million, 0.5),
  "kv.writes": perMillion(million, 5),
  "kv.deletes": perMillion(million, 5),
  "kv.lists": perMillion(million, 5),
  "kv.storageBytes": perGigabyte(1, 0.5),
  "queues.operations": perMillion(million, 0.4),
  "r2.classA": perMillion(million, 4.5, true),
  "r2.classB": perMillion(10 * million, 0.36, true),
  "r2.storageBytes": perGigabyte(10, 0.0185, true),
  "d1.rowsRead": perMillion(25_000 * million, 0.001),
  "d1.rowsWritten": perMillion(50 * million, 1),
  "d1.storageBytes": perGigabyte(5, 0.75),
  "do.requests": perMillion(million, 0.15, true),
  "do.gbSeconds": perMillion(400_000, 12.5, true),
  "do.rowsRead": perMillion(25_000 * million, 0.001, true),
  "do.rowsWritten": perMillion(50 * million, 1, true),
  "do.storageBytes": perGigabyte(5, 0.2, true),
};

export type Metric = keyof typeof prices;
export type Usage = Partial<Record<Metric, number>>;
export type StorageMetric = Extract<Metric, `${string}.storageBytes`>;
export const metrics = Object.keys(prices) as Metric[];

export function isStorage(metric: string): metric is StorageMetric {
  return metric.endsWith(".storageBytes");
}

export interface Settings {
  plan: Plan;
  used: Usage;
  limits: Usage;
  cpuMs?: number;
}

export function entries(usage: Usage): [Metric, number][] {
  return metrics.flatMap((key) => {
    const value = usage[key];
    return value === undefined ? [] : [[key, value]];
  });
}

function charge(metric: Metric, value: number, plan: Plan) {
  if (plan === "free" && !metric.startsWith("r2.")) return 0n;
  const { included, dollars, unit, roundUp } = prices[metric];
  const over = Math.max(0, value - included);
  const units = roundUp ? Math.ceil(over / unit) * unit : over;
  return (BigInt(units) * BigInt(Math.round(dollars * 1e9))) / BigInt(unit);
}

export function estimate(plan: Plan, usage: Usage) {
  const baseUsd = plan === "paid" ? 5 : 0;
  let overage = 0n;
  const charges: Usage = {};
  for (const [metric, value] of entries(usage)) {
    const cost = charge(metric, value, plan);
    overage += cost;
    if (cost) charges[metric] = Number(cost) / 1e9;
  }
  return { baseUsd, charges, totalUsd: Number(overage + BigInt(baseUsd) * 1_000_000_000n) / 1e9 };
}
