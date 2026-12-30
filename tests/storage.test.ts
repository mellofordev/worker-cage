import { describe, expect, test } from "bun:test";
import type { Settings } from "../src/core/plans.ts";
import type { Session } from "../src/node/session.ts";
import { call, servicesConfig, session, settled, timeout } from "./helpers.ts";

function services(
  name: string,
  settings: Partial<Settings>,
  run: (worker: Session) => Promise<void>,
  launch = {},
) {
  test(name, () => session(servicesConfig, settings, run, launch), timeout);
}

describe("storage", () => {
  services("tracks KV overwrites, streams and deletes", {}, async (worker) => {
    expect(JSON.parse((await call(worker, "store-kv")).body)).toBe("y".repeat(600));
    expect((await worker.snapshot()).usage["kv.storageBytes"]).toBe(1000);
  });

  services("tracks R2 objects, multipart uploads and deletes", {}, async (worker) => {
    await call(worker, "store-r2");
    expect((await worker.snapshot()).usage["r2.storageBytes"]).toBe(5000);
  });

  services("separates D1 growth from data that was already there", {}, async (worker) => {
    await call(worker, "store-d1");
    const { usage, sample } = await worker.snapshot();
    const growth = sample["d1.storageBytes"] ?? 0;
    expect(growth).toBeGreaterThan(40_000);
    expect(growth).toBeLessThan(80_000);
    expect(usage["d1.storageBytes"]).toBeGreaterThan(growth);
  });

  services("measures Durable Object rows and storage", {}, async (worker) => {
    expect((await call(worker, "room-store")).body).toBe("2");
    const { usage } = await worker.snapshot();
    expect(usage["do.storageBytes"]).toBeGreaterThan(20_000);
    expect(usage["do.rowsWritten"]).toBeGreaterThanOrEqual(4);
    expect(usage["do.rowsRead"]).toBeGreaterThanOrEqual(3);
  });

  services(
    "rejects a KV write that would exceed storage",
    { limits: { "kv.storageBytes": 500 } },
    async (worker) => {
      expect((await call(worker, "store-kv")).limit).toBe("kv.storageBytes");
      expect((await worker.snapshot()).usage["kv.storageBytes"]).toBeUndefined();
    },
  );

  services(
    "still allows reads once D1 storage is full",
    { limits: { "d1.storageBytes": 1000 } },
    async (worker) => {
      expect((await call(worker, "raw")).limit).toBeNull();
      expect((await call(worker, "exec")).limit).toBe("d1.storageBytes");
      expect((await call(worker, "raw")).limit).toBeNull();
    },
  );
});

describe("limits per invocation", () => {
  services("limits KV operations on Paid", { plan: "paid" }, async (worker) => {
    expect((await call(worker, "kv-operations")).limit).toBe("kv.operationsPerInvocation");
  });

  services("limits Cache API calls and D1 value size", {}, async (worker) => {
    expect((await call(worker, "cache")).limit).toBe("workers.cacheCalls");
    expect((await call(worker, "large-value")).limit).toBe("d1.valueBytes");
  });

  services("blocks outbound requests by default", {}, async (worker) => {
    expect((await fetch(`${worker.url}/api/outbound`)).status).toBe(500);
  });

  services(
    "limits outbound requests when they are allowed",
    {},
    async (worker) => {
      expect((await call(worker, "outbound-many")).limit).toBe("workers.externalSubrequests");
    },
    { allowOutbound: true },
  );
});

describe("Durable Object events", () => {
  services("counts alarms and WebSocket messages as requests", {}, async (worker) => {
    await call(worker, "room-alarm");
    await Bun.sleep(500);
    expect((await settled(worker)).usage).toMatchObject({ "do.requests": 2, "kv.writes": 1 });

    const socket = new WebSocket(`${worker.url.replace("http", "ws")}/api/socket`);
    const replies = Promise.withResolvers<void>();
    let received = 0;
    socket.onmessage = () => {
      if (++received === 21) replies.resolve();
    };
    await new Promise((resolve) => socket.addEventListener("open", resolve));
    for (let i = 0; i < 21; i++) socket.send("hi");
    await replies.promise;
    socket.close();
    expect((await worker.snapshot()).usage["do.requests"]).toBe(5);
  });
});
