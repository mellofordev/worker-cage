import { describe, expect, test } from "bun:test";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { observe } from "../src/node/observe.ts";
import { options } from "../src/node/options.ts";
import { snapshotTimeoutMs } from "../src/node/session.ts";
import { exampleConfig, runCli, servicesConfig, temporaryDirectory, timeout } from "./helpers.ts";

const root = dirname(import.meta.dir);

async function scenario(config: string, ...args: string[]) {
  const child = runCli(["test", "-c", config, ...args, "--json"]);
  const stdout = await child.stdout.text();
  return { code: await child.exited, stdout, output: JSON.parse(stdout) };
}

async function sessionDirectories(directory: string) {
  return (await readdir(directory)).filter((name) => name.startsWith("worker-cage-"));
}

async function startDev(config: string, TMPDIR: string) {
  const child = runCli(["dev", "-c", config, "--port", "0", "--json"], { TMPDIR });
  const decoder = new TextDecoder();
  let banner = "";
  for await (const chunk of child.stderr) {
    banner += decoder.decode(chunk);
    const url = /http:\/\/127\.0\.0\.1:\d+/.exec(banner)?.[0];
    if (url) return { child, url };
  }
  throw new Error(`Worker Cage did not start. ${banner}`);
}

describe("test command", () => {
  test(
    "fails on an unexpected quota hit even when the app catches it",
    async () => {
      const args = ["--path", "/cache/a", "--method", "PUT", "--limit", "kv.writes=0"];
      const { code, output } = await scenario(exampleConfig, ...args, "--expect-status", "503");
      expect(code).toBe(1);
      expect(output).toMatchObject({ failures: ["Unexpected quota violation."] });
    },
    timeout,
  );

  test(
    "handles expected failures and emits a single machine-readable report",
    async () => {
      const request = ["--method", "PUT", "--path", "/cache/{i}", "--body", "secret-value"];
      const expected = ["--expect-limit", "kv.writes", "--expect-status", "503"];
      const { code, stdout, output } = await scenario(
        exampleConfig,
        ...request,
        "--requests",
        "2",
        "--used",
        "kv.writes=1000",
        ...expected,
      );
      expect(code).toBe(0);
      expect(output).toMatchObject({
        schemaVersion: 3,
        failures: [],
        violations: { "kv.writes": 2 },
        statuses: { "503": 2 },
      });
      expect(stdout).not.toContain("secret-value");
    },
    timeout,
  );

  test(
    "accepts an expected limit reached by a queue consumer",
    async () => {
      const { code, output } = await scenario(
        servicesConfig,
        "--path",
        "/api/write-job",
        "--used",
        "kv.writes=1000",
        "--expect-limit",
        "kv.writes",
      );
      expect(output.failures).toEqual([]);
      expect(code).toBe(0);
    },
    timeout,
  );

  test(
    "accepts an expected queue operation limit",
    async () => {
      const { output } = await scenario(
        exampleConfig,
        "--path",
        "/orders",
        "--method",
        "POST",
        "--limit",
        "queues.operations=2",
        "--expect-limit",
        "queues.operations",
      );
      expect(output.failures).toEqual([]);
    },
    timeout,
  );

  test(
    "fails when background work outlives the drain timeout",
    async () => {
      const { code, output } = await scenario(
        servicesConfig,
        "--path",
        "/api/slow-job",
        "--drain-timeout-ms",
        "500",
      );
      expect(code).toBe(1);
      expect(output.failures).toEqual([
        "Background work did not finish: 0 task(s), 1 queue message(s).",
      ]);
    },
    timeout,
  );
});

describe("process lifecycle", () => {
  test(
    "dev survives a syntax error and cleans up on SIGTERM",
    () =>
      temporaryDirectory(async (directory) => {
        const project = await mkdtemp(join(root, ".worker-cage-"));
        try {
          await cp(dirname(exampleConfig), project, { recursive: true });
          const entry = join(project, "index.ts");
          const source = await Bun.file(entry).text();
          const { child, url } = await startDev(join(project, "wrangler.jsonc"), directory);
          await Bun.write(entry, `${source}\nconst broken = ;`);
          await Bun.sleep(snapshotTimeoutMs + 1000);
          expect(child.exitCode).toBeNull();
          await Bun.write(entry, source.replace("Not found", "Recovered"));
          let body = "";
          while (body !== "Recovered") {
            await Bun.sleep(100);
            body = await fetch(url, { signal: AbortSignal.timeout(1000) }).then(
              (response) => response.text(),
              () => "",
            );
          }
          child.kill("SIGTERM");
          expect(await child.exited).toBe(0);
          await expect(fetch(url)).rejects.toThrow();
          expect(await sessionDirectories(directory)).toEqual([]);
        } finally {
          await rm(project, { recursive: true, force: true });
        }
      }),
    timeout,
  );

  test(
    "a terminated test stops Wrangler and removes its state",
    () =>
      temporaryDirectory(async (directory) => {
        const args = ["test", "-c", servicesConfig, "--path", "/api/slow-job"];
        const child = runCli(args, { TMPDIR: directory });
        while (!(await sessionDirectories(directory)).length) await Bun.sleep(25);
        await Bun.sleep(3000);
        child.kill("SIGTERM");
        expect(await child.exited).toBe(143);
        expect(await sessionDirectories(directory)).toEqual([]);
      }),
    timeout,
  );
});

describe("arguments", () => {
  test("invalid arguments cannot silently change the scenario", () => {
    for (const args of [
      ["test", "--plan", "pro"],
      ["test", "--used", "kv.writes=-1"],
      ["test", "--limit", "__proto__=1"],
      ["estimate", "--usage", "kb.writes=5"],
      ["test", "--path", "//example.com"],
      ["test", "--requests", "0"],
      ["test", "--expect-limit", "kv.wrties"],
      ["test", "--expect-limit", "do.gbSeconds"],
      ["observe", "--config", exampleConfig],
      ["test", "--remote"],
    ])
      expect(() => options(args)).toThrow();
  });

  test("accepts billing meters and per-operation limits as expected limits", () => {
    for (const limit of ["kv.writes", "queues.batchBytes"])
      expect(options(["test", "--expect-limit", limit])).toMatchObject({ expectLimit: limit });
  });

  test("observer rejects a remote URL before sending traffic", async () => {
    await expect(observe("https://example.com")).rejects.toThrow("loopback");
  });
});
