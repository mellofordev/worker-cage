import { describe, expect, test } from "bun:test";
import { emptySnapshot, Meter, QuotaError } from "../src/core/meter.ts";
import { estimate, type Settings } from "../src/core/plans.ts";
import { project } from "../src/core/projection.ts";
import { report } from "../src/node/report.ts";

const free: Settings = { plan: "free", used: {}, limits: {} };
const paid: Settings = { ...free, plan: "paid" };

describe("billing", () => {
  test("matches Cloudflare's 15M requests at 7 CPU ms example", () => {
    expect(
      estimate("paid", { "workers.requests": 15_000_000, "workers.cpuMs": 105_000_000 }),
    ).toEqual({
      baseUsd: 5,
      charges: { "workers.requests": 1.5, "workers.cpuMs": 1.5 },
      totalUsd: 8,
    });
  });

  test("one subscription across products and prorated KV, D1 and Queue overages", () => {
    expect(
      estimate("paid", {
        "kv.reads": 11_000_000,
        "kv.writes": 1_500_000,
        "queues.operations": 3_000_000,
        "d1.rowsWritten": 50_500_000,
        "d1.rowsRead": 25_000_000_001,
      }).totalUsd,
    ).toBe(9.300000001);
  });

  test("R2 bills whole units independently of the Workers plan", () => {
    const usage = {
      "r2.classA": 1_000_001,
      "r2.classB": 10_000_001,
      "r2.storageBytes": 10_000_000_001,
    };
    expect(estimate("free", usage).totalUsd).toBe(4.8785);
    expect(estimate("paid", usage).totalUsd).toBe(9.8785);
  });

  test("Durable Object duration and requests round after the included usage", () => {
    expect(estimate("paid", { "do.requests": 1_500_000, "do.gbSeconds": 400_001 }).totalUsd).toBe(
      17.65,
    );
  });

  test("excludes pre-existing overages from the incremental cost", () => {
    const state = emptySnapshot({ "r2.classA": 1_000_001, "kv.writes": 1_000_000 });
    state.usage = { "r2.classA": 1, "kv.writes": 2 };
    const result = report("test", paid, state);
    expect(result.cost.incrementalUsd).toBe(0.00001);
    expect(result.cost.totalUsd).toBe(9.50001);
  });

  test("estimates the first daily bottleneck from the sample mix", () => {
    const result = project({ "workers.requests": 8, "queues.operations": 12 }, 4, 1_000_000);
    expect(result.free).toEqual({ metric: "queues.operations", requestsPerDay: 3333 });
    expect(result.usage["workers.requests"]).toBe(2_000_000);
    expect(result.paid.totalUsd).toBe(5.8);
  });

  test("projects from the whole session after a daily reset", () => {
    let now = Date.UTC(2026, 0, 30, 23, 59, 59);
    const meter = new Meter(free, () => now);
    for (let i = 0; i < 100; i++) {
      if (i === 99) now += 1000;
      meter.reserve("kv.writes");
    }
    const state = meter.snapshot();
    state.statuses = { "200": 100 };
    const result = report("dev", free, state, 1_000_000);
    expect(result.usage["kv.writes"]).toBe(1);
    expect(result.projection?.usage["kv.writes"]).toBe(1_000_000);
  });

  test("states what was measured, estimated and left out", () => {
    const state = emptySnapshot();
    state.services = ["workers", "queues", "d1"];
    state.usage = state.sample = { "workers.requests": 1 };
    state.statuses = { "200": 1 };
    const result = report("test", { ...free, cpuMs: 7 }, state, 1000);
    expect(result.coverage).toEqual({
      "workers.requests": "measured",
      "workers.cpuMs": "estimated",
      "queues.operations": "estimated",
      "d1.rowsRead": "measured",
      "d1.rowsWritten": "measured",
      "d1.storageBytes": "measured",
    });
    expect(result.projection?.missing).toEqual([]);
    state.unavailable = ["d1.rowsRead"];
    expect(report("test", free, state, 1000).projection).toBeUndefined();
  });

  test("suppresses projection when a sample is incomplete", () => {
    const state = emptySnapshot();
    state.usage = { "workers.requests": 3 };
    state.pendingMessages = 1;
    expect(report("test", free, state, 1000).projection).toBeUndefined();
  });
});

describe("quotas", () => {
  test("blocks the entire operation before a bulk request exceeds free quota", () => {
    const meter = new Meter({ ...free, used: { "kv.reads": 99_999 } });
    expect(() => meter.reserve("kv.reads", 2)).toThrow(QuotaError);
    meter.reserve("kv.reads");
    expect(meter.snapshot().usage["kv.reads"]).toBe(1);
  });

  test("uses a sliding one-second window per namespace and key on Paid", () => {
    let now = 900;
    const meter = new Meter(paid, () => now);
    meter.write("kv.writes", "a", "key");
    meter.write("kv.writes", "b", "key");
    now += 999;
    expect(() => meter.write("kv.writes", "a", "key")).toThrow(QuotaError);
    now++;
    meter.write("kv.writes", "a", "key");
    expect(meter.snapshot().usage["kv.writes"]).toBe(3);
  });

  test("queue throughput counts messages per queue independently of chunk billing", () => {
    let now = 0;
    const meter = new Meter(paid, () => now);
    for (let i = 0; i < 50; i++) meter.enqueue("orders", 100, 200);
    expect(() => meter.enqueue("orders", 1, 1)).toThrow(QuotaError);
    meter.enqueue("invoices", 1, 1);
    now = 1_000;
    meter.enqueue("orders", 1, 1);
    expect(meter.snapshot().usage["queues.operations"]).toBe(10_002);
  });

  test("separates UTC day and month boundaries", () => {
    let now = Date.UTC(2026, 0, 30, 23, 59, 59);
    const meter = new Meter({ ...free, used: { "kv.writes": 999, "r2.classA": 10 } }, () => now);
    meter.reserve("kv.writes");
    meter.reserve("r2.classA");
    now += 1000;
    expect(meter.snapshot().used).toEqual({ "r2.classA": 10 });
    expect(meter.snapshot().usage).toEqual({ "r2.classA": 1 });
    now += 86_400_000;
    expect(meter.snapshot().usage).toEqual({});
    expect(meter.snapshot().used).toEqual({});
  });

  test("recognizes quota errors wrapped by a library", () => {
    const meter = new Meter({ ...free, limits: { "kv.writes": 0 } });
    try {
      meter.reserve("kv.writes");
    } catch (cause) {
      meter.fail(new Error("Failed query", { cause }));
    }
    meter.fail(new Error("Unrelated"));
    expect(meter.snapshot().errors).toBe(1);
  });

  test("records a D1 overrun after execution and blocks subsequent queries", () => {
    const meter = new Meter({ ...free, limits: { "d1.rowsRead": 10 } });
    meter.record("d1.rowsRead", 15);
    expect(meter.snapshot().firstViolation?.blocked).toBe(false);
    expect(() => meter.checkDatabase("d1", [])).toThrow(QuotaError);
  });
});
