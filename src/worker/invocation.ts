import { AsyncLocalStorage } from "node:async_hooks";
import type { PlanLimits } from "../core/limits.ts";
import type { Meter } from "../core/meter.ts";

// Counts operations against limits that apply to a single invocation.
export class Invocation {
  private readonly counts = new AsyncLocalStorage<Map<string, number>>();
  private readonly meter: Meter;
  private readonly limits: PlanLimits;

  constructor(meter: Meter, limits: PlanLimits) {
    this.meter = meter;
    this.limits = limits;
  }

  run<T>(handler: () => T): T {
    return this.counts.run(new Map(), handler);
  }

  internalSubrequest() {
    this.count("workers.internalSubrequests");
  }

  externalSubrequest() {
    this.count("workers.externalSubrequests");
  }

  cacheCall() {
    this.count("workers.cacheCalls");
  }

  kvOperation() {
    this.internalSubrequest();
    this.count("kv.operationsPerInvocation");
  }

  private count(metric: keyof PlanLimits) {
    const counts = this.counts.getStore();
    if (!counts) return;
    const attempted = (counts.get(metric) ?? 0) + 1;
    counts.set(metric, attempted);
    this.meter.check(metric, attempted, this.limits[metric]);
  }
}
