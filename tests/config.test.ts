import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { unstable_readConfig } from "wrangler";
import { planLimits } from "../src/core/limits.ts";
import type { Plan } from "../src/core/plans.ts";
import { assertSupported, resourcesFor } from "../src/node/config.ts";
import { temporaryDirectory } from "./helpers.ts";

function resourcesWith(limits: Record<string, number> | undefined, plan: Plan = "paid") {
  return temporaryDirectory(async (directory) => {
    const path = join(directory, "wrangler.json");
    await Bun.write(join(directory, "index.ts"), "");
    await Bun.write(
      path,
      JSON.stringify({ name: "a", main: "index.ts", compatibility_date: "2026-01-01", limits }),
    );
    const config = unstable_readConfig({ config: path });
    assertSupported(config);
    return resourcesFor(config, plan);
  });
}

describe("configured limits", () => {
  test("override the Paid defaults", async () => {
    const defaults = await resourcesWith(undefined);
    expect(defaults.limits).toEqual(planLimits.paid);
    const { limits, warnings } = await resourcesWith({ cpu_ms: 50, subrequests: 0 });
    expect(limits).toEqual({
      ...planLimits.paid,
      "workers.cpuMsPerInvocation": 50,
      "workers.internalSubrequests": 0,
      "workers.externalSubrequests": 0,
    });
    expect(warnings).toEqual([]);
  });

  test("reject numbers that cannot be a limit", async () => {
    await expect(resourcesWith({ subrequests: -5 })).rejects.toThrow("limits.subrequests");
    await expect(resourcesWith({ cpu_ms: 1.5 }, "free")).rejects.toThrow("limits.cpu_ms");
  });

  test("warn about misspelled settings", async () => {
    const { warnings } = await resourcesWith({ subrequest: 5 });
    expect(warnings).toEqual(["Unknown limits settings ignored: subrequest."]);
  });
});
