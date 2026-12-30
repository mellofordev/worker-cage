import { describe, expect, spyOn, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { emptySnapshot } from "../src/core/meter.ts";
import { dev } from "../src/node/dev.ts";
import { type Options, options } from "../src/node/options.ts";
import { failures, runTest } from "../src/node/scenario.ts";

function parse<Mode extends Options["mode"]>(mode: Mode, ...args: string[]) {
  return options([mode, ...args]) as Extract<Options, { mode: Mode }>;
}

const close = async () => {};

test("a dropped connection is reported without losing the rest of the test", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/2") response.destroy();
    else response.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const worker = {
      url: `http://127.0.0.1:${port}`,
      running: () => true,
      snapshot: async () => emptySnapshot(),
      close,
    };
    const args = ["--path", "/{i}", "--method", "POST", "--requests", "5", "--settle-ms", "0"];
    const opts = parse("test", ...args);
    const outcome = await runTest(worker, opts);
    expect(outcome.responses).toEqual({ "200": 4 });
    expect(outcome.requestErrors).toHaveLength(1);
    expect(failures(opts, outcome)).toEqual([
      expect.stringContaining("1 request(s) got no complete response"),
      "Expected HTTP 2xx on all 5 requests.",
    ]);
  } finally {
    server.close();
  }
});

describe("dev", () => {
  test.serial(
    "warns once when usage cannot be read and names the server that stopped",
    async () => {
      const errors = spyOn(console, "error").mockImplementation(() => {});
      let reads = 0;
      const worker = {
        url: "http://127.0.0.1:1",
        running: () => reads < 4,
        snapshot() {
          reads++;
          return Promise.reject(new Error("Read failed."));
        },
        close,
      };
      try {
        const running = dev(worker, parse("dev", "--vite", "."), new AbortController().signal);
        await expect(running).rejects.toThrow("Vite stopped unexpectedly.");
        expect(errors.mock.calls.flat().filter((line) => line.includes("Read failed."))).toEqual([
          "Worker Cage: Usage is not updating. Read failed.",
        ]);
      } finally {
        errors.mockRestore();
      }
    },
  );
});
