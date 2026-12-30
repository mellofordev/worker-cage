import { describe, expect, test } from "bun:test";
import type { Settings } from "../src/core/plans.ts";
import type { Session } from "../src/node/session.ts";
import { call, servicesConfig, session, settled, timeout } from "./helpers.ts";

function services(
  name: string,
  settings: Partial<Settings>,
  run: (worker: Session) => Promise<void>,
) {
  test(name, () => session(servicesConfig, settings, run), timeout);
}

describe("binding coverage", () => {
  services(
    "enforces bindings captured at startup",
    { limits: { "kv.writes": 0 } },
    async (worker) => {
      expect((await call(worker, "captured")).limit).toBe("kv.writes");
    },
  );

  services("meters KV writes and queue sends made inside a Durable Object", {}, async (worker) => {
    await call(worker, "room");
    const state = await settled(worker);
    expect(state.usage).toEqual({
      "workers.requests": 2,
      "kv.writes": 3,
      "kv.storageBytes": 3,
      "queues.operations": 3,
      "do.requests": 1,
    });
    expect(state.errors).toBe(0);
  });

  services(
    "recognizes a quota error thrown through Durable Object RPC",
    { limits: { "kv.writes": 0 } },
    async (worker) => {
      expect((await call(worker, "room")).limit).toBe("kv.writes");
      expect(await worker.snapshot()).toMatchObject({ errors: 0, violations: { "kv.writes": 1 } });
    },
  );

  services("limits subrequests separately for each invocation", {}, async (worker) => {
    const results = await Promise.all([call(worker, "subrequests"), call(worker, "subrequests")]);
    expect(results.map(({ limit }) => limit)).toEqual([
      "workers.internalSubrequests",
      "workers.internalSubrequests",
    ]);
    expect((await worker.snapshot()).usage["kv.reads"]).toBe(2000);
  });

  services("serves static assets unmetered and keeps remote AI offline", {}, async (worker) => {
    expect(await (await fetch(worker.url)).text()).toContain("App shell");
    const state = await worker.snapshot();
    expect(state.usage).toEqual({});
    expect(state.warnings).toContain(
      "Not metered: ai, send_email. Remote-only bindings fail when called.",
    );
    expect((await fetch(`${worker.url}/api/ai`)).status).toBe(500);
  });
});

describe("D1", () => {
  services("applies migrations and counts rows without changing results", {}, async (worker) => {
    expect(JSON.parse((await call(worker, "raw")).body)).toEqual([
      [1, 2, "a"],
      [1, 2, "b"],
      [1, 2, "c"],
    ]);
    expect((await worker.snapshot()).usage["d1.rowsRead"]).toBe(3);
    expect(JSON.parse((await call(worker, "returning")).body)).toEqual([[4, "d"]]);
    await call(worker, "exec");
    const { usage, unavailable } = await worker.snapshot();
    expect(usage["d1.rowsWritten"]).toBe(2);
    expect(unavailable).toEqual([]);
  });

  services("blocks raw() after the row limit", { limits: { "d1.rowsRead": 3 } }, async (worker) => {
    expect((await call(worker, "raw")).limit).toBeNull();
    expect((await call(worker, "raw")).limit).toBe("d1.rowsRead");
  });
});

describe("background work", () => {
  services("waits for waitUntil work", { limits: { "kv.writes": 0 } }, async (worker) => {
    await call(worker, "later");
    expect(await settled(worker)).toMatchObject({
      pendingTasks: 0,
      errors: 0,
      violations: { "kv.writes": 1 },
    });
  });

  services("reports waitUntil failures", {}, async (worker) => {
    await call(worker, "failing-later");
    expect((await settled(worker)).errors).toBe(1);
  });

  services("counts dead-letter writes and their delivery", {}, async (worker) => {
    await call(worker, "failing-job");
    const state = await settled(worker);
    expect(state.pendingMessages).toBe(0);
    expect(state.usage["queues.operations"]).toBe(6);
  });

  services("settles messages dropped after their final retry", {}, async (worker) => {
    await call(worker, "failing-orphan");
    const state = await settled(worker);
    expect(state.pendingMessages).toBe(0);
    expect(state.usage["queues.operations"]).toBe(3);
  });

  services("does not wait for queues consumed elsewhere", {}, async (worker) => {
    await call(worker, "external");
    const state = await settled(worker);
    expect(state.pendingMessages).toBe(0);
    expect(state.warnings).toContain(
      "Queue external has no consumer in this Worker. Only its sends are counted.",
    );
  });

  services("accepts V8 messages that JSON cannot represent", {}, async (worker) => {
    expect((await fetch(`${worker.url}/api/bigint`)).status).toBe(200);
    const state = await settled(worker);
    expect(state.usage["queues.operations"]).toBe(3);
    expect(state.errors).toBe(0);
  });
});
