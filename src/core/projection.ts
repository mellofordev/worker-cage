import { daily, freeCaps } from "./limits.ts";
import { entries, estimate, isStorage, type Metric, type Usage } from "./plans.ts";

const daysPerMonth = 30;

export function project(usage: Usage, requests: number, monthlyRequests: number) {
  if (!requests) throw new Error("Projection requires at least one HTTP request.");
  const projected: Usage = {};
  let firstLimit: { metric: Metric; requestsPerDay: number } | undefined;
  let firstFull: { metric: Metric; days: number } | undefined;
  for (const [metric, value] of entries(usage)) {
    if (value <= 0) continue;
    const scaled = Math.ceil((value * monthlyRequests) / requests);
    if (!Number.isSafeInteger(scaled))
      throw new Error("Projected usage exceeds safe integer range.");
    projected[metric] = scaled;
    const capacityBytes = isStorage(metric) ? freeCaps[metric] : undefined;
    if (capacityBytes !== undefined) {
      const days = Math.floor((capacityBytes * daysPerMonth) / scaled);
      if (!firstFull || days < firstFull.days) firstFull = { metric, days };
    }
    const limit = daily[metric];
    if (limit === undefined) continue;
    const capacity = Math.floor((limit * requests) / value);
    if (!firstLimit || capacity < firstLimit.requestsPerDay) {
      firstLimit = { metric, requestsPerDay: capacity };
    }
  }
  return {
    sampledRequests: requests,
    monthlyRequests,
    usage: projected,
    paid: estimate("paid", projected),
    free: firstLimit,
    freeStorage: firstFull,
  };
}
