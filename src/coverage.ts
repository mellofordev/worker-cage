import type { Snapshot } from "./meter.ts";
import { isStorage, type Metric, metrics } from "./plans.ts";

type Coverage = "measured" | "estimated" | "excluded" | "unavailable";

const levels: Record<Metric, Coverage> = {
  "workers.requests": "measured",
  "workers.cpuMs": "excluded",
  "kv.reads": "measured",
  "kv.writes": "measured",
  "kv.deletes": "measured",
  "kv.lists": "measured",
  "kv.storageBytes": "estimated",
  "queues.operations": "estimated",
  "r2.classA": "measured",
  "r2.classB": "measured",
  "r2.storageBytes": "measured",
  "d1.rowsRead": "measured",
  "d1.rowsWritten": "measured",
  "d1.storageBytes": "measured",
  "do.requests": "estimated",
  "do.gbSeconds": "excluded",
  "do.rowsRead": "estimated",
  "do.rowsWritten": "estimated",
  "do.storageBytes": "measured",
};

function isTraced(metric: Metric) {
  return !isStorage(metric) && !metric.startsWith("do.rows");
}

export function coverageOf({ services, unavailable }: Snapshot, observed: boolean, cpuMs?: number) {
  const coverage: Partial<Record<Metric, Coverage>> = {};
  for (const metric of metrics) {
    if (!services.some((service) => metric.startsWith(`${service}.`))) continue;
    if (unavailable.includes(metric)) coverage[metric] = "unavailable";
    else coverage[metric] = observed && !isTraced(metric) ? "excluded" : levels[metric];
  }
  if (cpuMs !== undefined) coverage["workers.cpuMs"] = "estimated";
  return coverage;
}

export function withCoverage(
  coverage: Partial<Record<Metric, Coverage>>,
  ...wanted: Coverage[]
): Metric[] {
  return metrics.filter((metric) => {
    const level = coverage[metric];
    return level !== undefined && wanted.includes(level);
  });
}
