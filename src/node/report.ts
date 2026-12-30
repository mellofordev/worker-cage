import { coverageOf, withCoverage } from "../core/coverage.ts";
import { capFor, daily } from "../core/limits.ts";
import type { Snapshot } from "../core/meter.ts";
import {
  entries,
  estimate,
  gigabyte,
  isStorage,
  type Metric,
  metrics,
  prices,
  pricingDate,
  type Settings,
  type Usage,
} from "../core/plans.ts";
import { project } from "../core/projection.ts";

type Mode = "dev" | "test" | "estimate" | "observe";

export function report(mode: Mode, settings: Settings, state: Snapshot, monthlyRequests?: number) {
  const { plan, cpuMs } = settings;
  const { used, errors, pendingMessages, pendingTasks, unavailable, firstViolation } = state;
  const usage = { ...state.usage };
  const sample = { ...state.sample };
  const warnings = [...state.warnings];
  if (mode === "observe" && cpuMs !== undefined) {
    for (const counts of [usage, sample]) {
      counts["workers.cpuMs"] = (counts["workers.requests"] ?? 0) * cpuMs;
    }
  }
  if (pendingMessages) warnings.push(`${pendingMessages} queue message(s) still outstanding.`);
  if (pendingTasks) warnings.push(`${pendingTasks} background task(s) still running.`);
  const coverage = mode === "estimate" ? {} : coverageOf(state, mode === "observe", cpuMs);

  const totals: Usage = {};
  const counters = metrics.flatMap((metric) => {
    if (used[metric] === undefined && usage[metric] === undefined) return [];
    const total = (used[metric] ?? 0) + (usage[metric] ?? 0);
    if (!Number.isSafeInteger(total)) throw new Error(`Unsafe total for ${metric}.`);
    totals[metric] = total;
    const cap = capFor(settings, metric);
    const included =
      plan === "paid" || metric.startsWith("r2.") ? prices[metric].included : undefined;
    const period =
      plan === "free" && daily[metric]
        ? "day"
        : isStorage(metric) && cap !== undefined
          ? "account"
          : "month";
    const threshold = cap ?? included;
    if (cap !== undefined && total > cap)
      warnings.push(`${metric} exceeds the ${period} limit of ${cap}.`);
    return [
      {
        metric,
        total,
        period,
        cap,
        included,
        remaining: threshold === undefined ? undefined : Math.max(0, threshold - total),
      },
    ];
  });

  const cost = estimate(plan, totals);
  const baseline = estimate(plan, used);
  const incrementalUsd = Number((cost.totalUsd - baseline.totalUsd).toFixed(9));
  let projection: (ReturnType<typeof project> & { missing: Metric[] }) | undefined;
  if (monthlyRequests) {
    const requests = Object.values(state.statuses).reduce((sum, count) => sum + count, 0);
    const httpErrors = Object.keys(state.statuses).some((status) => Number(status) >= 400);
    const incomplete = errors || pendingMessages || pendingTasks || unavailable.length;
    if (firstViolation || incomplete || !requests || httpErrors) {
      warnings.push(
        "Projection skipped. Use a complete sample without errors or blocked operations.",
      );
    } else {
      projection = {
        ...project(sample, requests, monthlyRequests),
        missing: withCoverage(coverage, "excluded"),
      };
    }
  }
  return {
    schemaVersion: 3,
    pricingDate,
    plan,
    mode,
    ...state,
    usage,
    sample,
    coverage,
    cpuMsPerInvocation: cpuMs,
    counters,
    cost: { ...cost, incrementalUsd },
    projection,
    warnings,
  };
}

const number = new Intl.NumberFormat("en-US");

function quantity(metric: Metric, value: number) {
  if (!isStorage(metric)) return number.format(value);
  const [unit, size] =
    value >= gigabyte ? ["GB", gigabyte] : value >= 1e6 ? ["MB", 1e6] : ["KB", 1e3];
  return `${number.format(Number((value / Number(size)).toFixed(2)))} ${unit}`;
}

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 9,
});

export function printReport(
  result: ReturnType<typeof report> & { failures?: string[] },
  json: boolean,
) {
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }
  const { plan, cost, projection, counters, statuses, firstViolation, violations } = result;
  const lines = [`Worker Cage  /  ${plan.toUpperCase()}  /  ${result.mode}`];
  const http = Object.entries(statuses).map(([code, n]) => `${code} × ${n}`);
  if (http.length) lines.push(`HTTP  ${http.join("   ")}`);
  if (result.errors) lines.push(`Runtime errors  ${result.errors}`);
  const rows = [["Meter", "Run", "Total", "Allowance", "Left", "Overage"]];
  for (const { metric, total, period, cap, included, remaining } of counters) {
    const threshold = cap ?? included;
    const label =
      threshold === undefined
        ? "—"
        : `${quantity(metric, threshold)}/${period} ${cap === undefined ? "incl." : "cap"}`;
    const run = quantity(metric, result.usage[metric] ?? 0);
    const overage = money.format(cost.charges[metric] ?? 0);
    rows.push([
      metric,
      run,
      quantity(metric, total),
      label,
      remaining === undefined ? "—" : quantity(metric, remaining),
      overage,
    ]);
  }
  if (counters.length) {
    const widths = rows[0]?.map((_, i) => Math.max(...rows.map((row) => row[i]?.length ?? 0)));
    lines.push(
      "",
      ...rows.map((row) =>
        row
          .map((cell, i) => {
            const width = widths?.[i] ?? 0;
            return i === 0 ? cell.padEnd(width) : cell.padStart(width);
          })
          .join("  "),
      ),
    );
  } else lines.push("No usage recorded.");
  if (firstViolation) {
    const { metric, limit, attempted, blocked } = firstViolation;
    lines.push(
      "",
      `First limit  ${metric}  ${attempted} > ${limit} (${blocked ? "blocked" : "recorded after execution"})`,
    );
    lines.push(
      `Hits  ${Object.entries(violations)
        .map(([name, n]) => `${name} × ${n}`)
        .join(", ")}`,
    );
  }
  lines.push(
    "",
    `Estimated total  ${money.format(cost.totalUsd)}   Base  ${money.format(cost.baseUsd)}   Run  +${money.format(cost.incrementalUsd)}`,
  );
  if (result.cpuMsPerInvocation !== undefined)
    lines.push(`Assumed CPU  ${result.cpuMsPerInvocation} ms/invocation`);
  if (projection) {
    lines.push(
      `Projected Paid  ${money.format(projection.paid.totalUsd)}/month at ${number.format(projection.monthlyRequests)} HTTP requests/month`,
    );
    for (const [metric, charge] of entries(projection.paid.charges)) {
      lines.push(`  ${metric}  ${money.format(charge)} beyond included usage`);
    }
    if (projection.free)
      lines.push(
        `First Free limit  ${projection.free.metric} at ~${number.format(projection.free.requestsPerDay)} HTTP requests/day`,
      );
    if (projection.freeStorage)
      lines.push(
        `Free storage full  ${projection.freeStorage.metric} after ~${number.format(projection.freeStorage.days)} days at that traffic`,
      );
  }
  const estimated = withCoverage(result.coverage, "estimated");
  const missing = withCoverage(result.coverage, "excluded", "unavailable");
  if (estimated.length) lines.push("", `Estimated     ${estimated.join(", ")}`);
  if (missing.length) lines.push(`Not measured  ${missing.join(", ")}`);
  for (const warning of result.warnings) lines.push(`  • ${warning}`);
  console.log(lines.join("\n"));
}
