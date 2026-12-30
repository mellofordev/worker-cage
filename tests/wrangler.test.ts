import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import type { Settings } from "../src/core/plans.ts";
import { observe } from "../src/node/observe.ts";
import { report } from "../src/node/report.ts";
import {
  exampleConfig,
  plainServer,
  session,
  settled,
  temporaryDirectory,
  timeout,
} from "./helpers.ts";

describe("Wrangler local", () => {
  test(
    "reads completed spans on plain Wrangler without returning private data",
    () =>
      temporaryDirectory(async (state) => {
        const command = [require.resolve("wrangler"), "dev", "--config", exampleConfig];
        const flags = ["--ip", "127.0.0.1", "--port", "0", "--inspector-port", "0"];
        const args = [...command, ...flags, "--local", "--persist-to", state];
        await plainServer(args, dirname(exampleConfig), async (url) => {
          await fetch(`${url}/cache/private-key`);
          await fetch(`${url}/scan`);
          await fetch(`${url}/orders`, { method: "POST", body: "private-body" });
          const deadline = Date.now() + 5000;
          let state = await observe(url);
          while (state.usage["kv.writes"] !== 2 && Date.now() < deadline) {
            await Bun.sleep(50);
            state = await observe(url);
          }
          expect(state.usage).toMatchObject({
            "workers.requests": 4,
            "d1.rowsRead": 3,
            "kv.reads": 1,
            "r2.classA": 1,
            "r2.classB": 1,
            "queues.operations": 3,
          });
          expect(state.errors).toBe(0);
          expect(state.statuses).toEqual({ "200": 1, "201": 1, "404": 1 });
          expect(JSON.stringify(state)).not.toMatch(/private-|SELECT/);
          expect((await observe(url, 0, "another-worker")).usage).toEqual({});
        });
      }),
    timeout,
  );

  test(
    "only one concurrent write reaches KV and the Worker handles rejections",
    () =>
      session(exampleConfig, { used: { "kv.writes": 999 } }, async ({ url, snapshot }) => {
        const keys = Array.from({ length: 8 }, (_, i) => `${url}/cache/key-${i}`);
        const statuses = await Promise.all(
          keys.map(async (key) => {
            const response = await fetch(key, { method: "PUT", body: "stored" });
            await response.text();
            return response.status;
          }),
        );
        expect(statuses.filter((code) => code === 201)).toHaveLength(1);
        expect(statuses.filter((code) => code === 503)).toHaveLength(7);
        for (const [index, key] of keys.entries()) {
          const response = await fetch(key);
          expect(response.status).toBe(statuses[index] === 201 ? 200 : 404);
          await response.text();
        }
        const result = await snapshot();
        expect(result.usage).toEqual({
          "workers.requests": 16,
          "kv.writes": 1,
          "kv.reads": 8,
          "kv.storageBytes": 6,
        });
        expect(result.violations).toEqual({ "kv.writes": 7 });
        expect(result.firstViolation?.attempted).toBe(1001);
        expect(JSON.stringify(result)).not.toContain("key-");
      }),
    timeout,
  );

  test(
    "paid overage succeeds with isolated storage and meters queue consumers",
    () =>
      session(
        exampleConfig,
        { plan: "paid", used: { "kv.writes": 1_000_000 }, cpuMs: 7 },
        async (worker) => {
          const { url } = worker;
          expect((await fetch(`${url}/cache/key-0`)).status).toBe(404);
          const response = await fetch(`${url}/orders`, { method: "POST", body: "coffee" });
          expect(response.status).toBe(201);
          await response.text();
          const state = await settled(worker);
          expect(state.usage).toEqual({
            "workers.requests": 3,
            "workers.cpuMs": 21,
            "kv.reads": 1,
            "kv.writes": 2,
            "kv.storageBytes": 10,
            "r2.storageBytes": 6,
            "r2.classA": 1,
            "r2.classB": 1,
            "queues.operations": 3,
          });
          expect(state.violations).toEqual({});
          const settings: Settings = { plan: "paid", used: state.used, limits: {}, cpuMs: 7 };
          expect(report("test", settings, state).cost.incrementalUsd).toBe(0.00001);
        },
      ),
    timeout,
  );

  test(
    "a two-chunk message and a retried message cost ten operations",
    () =>
      session(exampleConfig, {}, async (worker) => {
        const { url, snapshot } = worker;
        const response = await fetch(`${url}/events`, { method: "POST", body: "x".repeat(64500) });
        expect(response.status).toBe(202);
        const state = await settled(worker);
        expect(state.usage["queues.operations"]).toBe(10);
        expect(state.usage["kv.writes"]).toBe(2);
        const rejected = await fetch(`${url}/events`, { method: "POST", body: "y".repeat(128000) });
        expect(rejected.headers.get("x-worker-cage-limit")).toBe("queues.messageBytes");
        expect((await snapshot()).usage["queues.operations"]).toBe(10);
      }),
    timeout,
  );

  test(
    "CPU simulation short-circuits the handler and a request cap blocks further invocations",
    () =>
      session(
        exampleConfig,
        { cpuMs: 11, used: { "workers.requests": 99_999 } },
        async ({ url, snapshot }) => {
          const first = await fetch(`${url}/lookup`);
          expect(first.headers.get("x-worker-cage-limit")).toBe("workers.cpuMsPerInvocation");
          const second = await fetch(`${url}/lookup`);
          expect(second.headers.get("x-worker-cage-limit")).toBe("workers.requests");
          expect((await snapshot()).usage).toEqual({ "workers.requests": 1 });
        },
      ),
    timeout,
  );

  test(
    "D1 metadata, batch, KV bulk lookup, and Durable Object RPC",
    () =>
      session(exampleConfig, { limits: { "do.requests": 1 } }, async ({ url, snapshot }) => {
        expect((await fetch(`${url}/scan`)).status).toBe(200);
        expect((await snapshot()).usage).toMatchObject({ "d1.rowsRead": 3, "d1.rowsWritten": 4 });
        expect(await (await fetch(`${url}/batch`)).json()).toBe(1);
        expect((await fetch(`${url}/lookup`)).status).toBe(200);
        expect(await (await fetch(`${url}/count`)).json()).toBe(1);
        const second = await fetch(`${url}/count`);
        expect(second.status).toBe(429);
        expect(second.headers.get("x-worker-cage-limit")).toBe("do.requests");
        expect((await snapshot()).usage).toMatchObject({
          "d1.rowsRead": 5,
          "d1.rowsWritten": 7,
          "kv.reads": 3,
          "do.requests": 1,
        });
      }),
    timeout,
  );
});
