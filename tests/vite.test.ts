import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { observe } from "../src/node/observe.ts";
import { workerCage } from "../src/vite.ts";
import {
  call,
  plainServer,
  runCli,
  servicesConfig,
  session,
  settled,
  timeout,
  viteProject,
} from "./helpers.ts";

const vite = { vite: viteProject };

describe("Vite", () => {
  test.serial(
    "meters handlers, captured bindings, Durable Objects and queues",
    () =>
      session(
        servicesConfig,
        {},
        async (worker) => {
          expect(await (await fetch(worker.url)).text()).toContain("Vite shell");
          await call(worker, "captured");
          await call(worker, "room");
          expect(JSON.parse((await call(worker, "raw")).body)).toHaveLength(3);
          expect((await call(worker, "room-store")).body).toBe("2");
          expect((await fetch(`${worker.url}/api/ai`)).status).toBe(500);
          const { usage, errors } = await settled(worker);
          expect(usage).toMatchObject({
            "workers.requests": 6,
            "kv.writes": 4,
            "queues.operations": 3,
            "d1.rowsRead": 3,
            "do.requests": 2,
          });
          expect(usage["do.storageBytes"]).toBeGreaterThan(20_000);
          expect(errors).toBe(1);
        },
        vite,
      ),
    timeout,
  );

  test.serial(
    "enforces limits and keeps counting across a reload",
    () =>
      session(
        servicesConfig,
        { limits: { "kv.writes": 1 } },
        async (worker) => {
          expect((await call(worker, "captured")).limit).toBeNull();
          const entry = join(viteProject, "../services/index.ts");
          await Bun.write(entry, await Bun.file(entry).text());
          await Bun.sleep(1000);
          expect((await call(worker, "captured")).limit).toBe("kv.writes");
          expect(await worker.snapshot()).toMatchObject({
            usage: { "workers.requests": 2, "kv.writes": 1 },
            violations: { "kv.writes": 1 },
          });
        },
        vite,
      ),
    timeout,
  );

  test.serial(
    "runs from the CLI",
    async () => {
      const args = ["test", "--vite", viteProject, "-c", servicesConfig, "--path", "/api/later"];
      const child = runCli([...args, "--limit", "kv.writes=0", "--expect-limit", "kv.writes"]);
      const [output, errors] = await Promise.all([child.stdout.text(), child.stderr.text()]);
      expect(`${await child.exited} ${errors}`).toStartWith("0");
      expect(output).toContain("kv.writes  1 > 0 (blocked)");
    },
    timeout,
  );

  test.serial(
    "observe ignores the plugin's own requests",
    async () => {
      const vite = resolve("node_modules/vite/bin/vite.js");
      const command = [vite, "dev", "--host", "127.0.0.1", "--port", "0"];
      await plainServer(command, join(import.meta.dir, "fixtures/vite-plain"), async (url) => {
        await fetch(`${url}/orders`, { method: "POST", body: "coffee" });
        await fetch(`${url}/count`);
        const deadline = Date.now() + 5000;
        let state = await observe(url);
        while (state.usage["kv.writes"] !== 2 && Date.now() < deadline) {
          await Bun.sleep(50);
          state = await observe(url);
        }
        expect(state.usage).toMatchObject({ "workers.requests": 3, "do.requests": 1 });
        expect(state.statuses).toEqual({ "200": 1, "201": 1 });
      });
    },
    timeout,
  );

  test("leaves the plugin options alone outside Worker Cage", () => {
    const options = { configPath: "wrangler.jsonc" };
    expect(workerCage(options)).toBe(options);
  });
});
