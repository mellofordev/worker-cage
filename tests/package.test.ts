import { expect, test } from "bun:test";
import { exampleConfig, timeout } from "./helpers.ts";

async function run(...command: string[]) {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${command.join(" ")} exited with ${code}.\n${stdout}${stderr}`);
  return stdout;
}

test(
  "the built package runs on Node",
  async () => {
    await run("bun", "run", "build");
    const args = ["-c", exampleConfig, "--path", "/orders", "--method", "POST", "--json"];
    const report = JSON.parse(await run("node", "dist/cli.js", "test", ...args));
    expect(report).toMatchObject({ failures: [], usage: { "queues.operations": 3 } });
    const script = 'import("worker-cage/vite").then((m) => console.log(typeof m.workerCage))';
    expect(await run("node", "--input-type=module", "-e", script)).toBe("function\n");
  },
  timeout,
);
