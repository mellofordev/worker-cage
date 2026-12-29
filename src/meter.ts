import { capFor, daily, type FixedLimit, fixedLimits, type LimitName } from "./limits.ts";
import {
  entries,
  isStorage,
  type Metric,
  type Settings,
  type StorageMetric,
  type Usage,
} from "./plans.ts";

export interface Violation {
  metric: string;
  limit: number;
  attempted: number;
  blocked: boolean;
}

export interface Snapshot {
  services: string[];
  used: Usage;
  usage: Usage;
  sample: Usage;
  unavailable: Metric[];
  violations: Record<string, number>;
  firstViolation?: Violation;
  statuses: Record<string, number>;
  errors: number;
  pendingMessages: number;
  pendingTasks: number;
  warnings: string[];
}

export function emptySnapshot(used: Usage = {}): Snapshot {
  return {
    services: ["workers"],
    used: { ...used },
    usage: {},
    sample: {},
    unavailable: [],
    violations: {},
    statuses: {},
    errors: 0,
    pendingMessages: 0,
    pendingTasks: 0,
    warnings: [],
  };
}

export class QuotaError extends Error {
  constructor({ metric, limit, attempted }: Violation) {
    super(`Worker Cage: ${metric} limit exceeded (${attempted} > ${limit})`);
    this.name = "QuotaError";
  }
}

const growsStorage = /^\s*(insert|replace|create)\b/i;
const quotaMessage = /Worker Cage: (\S+) limit exceeded \((\d+) > (\d+)\)/;

// Durable Object RPC rebuilds errors and libraries wrap them, so only the message is reliable.
export function quotaViolation(error: unknown): Violation | undefined {
  if (!(error instanceof Error)) return;
  const [, metric, attempted, limit] = quotaMessage.exec(error.message) ?? [];
  if (!metric) return quotaViolation(error.cause);
  return { metric, limit: Number(limit), attempted: Number(attempted), blocked: true };
}

export class Meter {
  readonly state: Snapshot;
  private day?: string;
  private readonly writes = new Map<string, number>();
  private readonly sends = new Map<string, number[]>();
  private readonly sizes = new Map<string, number>();
  private readonly settings: Settings;
  private readonly now: () => number;

  constructor(settings: Settings, now = Date.now) {
    this.settings = settings;
    this.now = now;
    this.state = emptySnapshot(settings.used);
  }

  snapshot() {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.day && this.day !== day) {
      const nextMonth = this.day.slice(0, 7) !== day.slice(0, 7);
      for (const usage of [this.state.usage, this.state.used]) {
        for (const [metric] of entries(usage)) {
          if (isStorage(metric)) continue;
          if (nextMonth || (this.settings.plan === "free" && daily[metric])) delete usage[metric];
        }
      }
    }
    this.day = day;
    return this.state;
  }

  warn(message: string) {
    if (!this.state.warnings.includes(message)) this.state.warnings.push(message);
  }

  markUnavailable(...metrics: Metric[]) {
    this.state.unavailable = [...new Set([...this.state.unavailable, ...metrics])];
  }

  fail(error: unknown) {
    if (!quotaViolation(error)) this.state.errors++;
  }

  check(metric: LimitName, attempted: number, limit: number, blocked = true) {
    if (attempted <= limit) return;
    const { violations } = this.state;
    violations[metric] = (violations[metric] ?? 0) + 1;
    const violation = { metric, limit, attempted, blocked };
    this.state.firstViolation ??= violation;
    if (blocked) throw new QuotaError(violation);
  }

  checkFixed(metric: FixedLimit, attempted: number) {
    this.check(metric, attempted, fixedLimits[metric]);
  }

  reserve(metric: Metric, amount = 1) {
    this.checkCap(metric, amount);
    this.add(metric, amount);
  }

  record(metric: Metric, amount: number) {
    this.add(metric, amount);
    this.checkCap(metric, 0, false);
  }

  checkDatabase(service: "d1" | "do", queries: string[]) {
    this.checkCap(`${service}.rowsRead`, 1);
    this.checkCap(`${service}.rowsWritten`, 1);
    if (queries.some((query) => growsStorage.test(query)))
      this.checkCap(`${service}.storageBytes`, 1);
  }

  storedBytes(metric: StorageMetric, id: string) {
    return this.sizes.get(`${metric}:${id}`);
  }

  checkStorage(metric: StorageMetric, id: string, bytes: number) {
    this.checkCap(metric, bytes - (this.storedBytes(metric, id) ?? 0));
  }

  // A baseline is data that existed before the session, so it counts as stored but not as growth.
  resize(metric: StorageMetric, id: string, bytes: number, baseline = 0) {
    const previous = this.storedBytes(metric, id);
    if (previous === bytes) return;
    this.sizes.set(`${metric}:${id}`, bytes);
    const { usage, sample } = this.snapshot();
    usage[metric] = (usage[metric] ?? 0) + bytes - (previous ?? 0);
    sample[metric] = (sample[metric] ?? 0) + bytes - (previous ?? baseline);
    if (bytes > (previous ?? 0)) this.checkCap(metric, 0, false);
  }

  write(metric: "kv.writes" | "r2.classA", namespace: string, key: string) {
    const now = this.now();
    for (const [id, time] of this.writes) {
      if (time > now - 1000) break;
      this.writes.delete(id);
    }
    const id = JSON.stringify([metric, namespace, key]);
    if (this.writes.has(id)) this.checkFixed(`${metric}.sameKeyPerSecond`, 2);
    this.reserve(metric);
    this.writes.set(id, now);
  }

  enqueue(queue: string, messages: number, operations: number) {
    const now = this.now();
    const recent = this.sends.get(queue) ?? [];
    let expired = 0;
    while (expired < recent.length && (recent[expired] ?? 0) <= now - 1000) expired++;
    if (expired) recent.splice(0, expired);
    this.checkFixed("queues.messagesPerSecond", recent.length + messages);
    this.reserve("queues.operations", operations);
    for (let i = 0; i < messages; i++) recent.push(now);
    this.sends.set(queue, recent);
  }

  private add(metric: Metric, amount: number) {
    const { usage, sample } = this.snapshot();
    usage[metric] = (usage[metric] ?? 0) + amount;
    sample[metric] = (sample[metric] ?? 0) + amount;
  }

  private checkCap(metric: Metric, extra: number, blocked = true) {
    const limit = capFor(this.settings, metric);
    if (limit === undefined) return;
    const { usage, used } = this.snapshot();
    this.check(metric, (usage[metric] ?? 0) + (used[metric] ?? 0) + extra, limit, blocked);
  }
}
