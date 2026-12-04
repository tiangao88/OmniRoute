import type { DailyCostRow } from "@/lib/db/usageAnalytics";
import type { DailyEndpointCostRow } from "@/lib/db/usageAnalytics/requestEndpointUsage";
import { roundCost } from "./analyticsPricing";

const MAX_ROWS = 2_000;
type EndpointUsageRow = Pick<
  DailyEndpointCostRow,
  "endpoint" | "provider" | "requests" | "totalTokens" | "successfulRequests"
> & { rawModel: string; cost: number };
type Summary = { totalRequests: number; totalTokens: number; totalCost: number };
const cohortKey = ({ date, provider, model, serviceTier }: DailyCostRow) =>
  JSON.stringify([date, provider, model, serviceTier]);
const safeCount = (value: number) => Number.isSafeInteger(value) && value >= 0;
const safeCost = (value: number) => Number.isFinite(value) && value >= 0;
function safeIdentity(value: string) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 256 ||
    /[?#]/.test(value) ||
    value.includes("://")
  )
    return "unknown";
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) return "unknown";
  }
  return value;
}

/**
 * Endpoint rows partition the billing cohorts already used by the daily report.
 * If the pricing function is not additive across a cohort's endpoints (for
 * example a cache-token clamp), preserve its price once with no claimed endpoint.
 */
export function buildRequestEndpointUsage(
  dailyCosts: DailyCostRow[],
  endpointCosts: DailyEndpointCostRow[] | undefined,
  price: (row: DailyCostRow) => number,
  summary: Summary
): { version: 1; rows: EndpointUsageRow[] } | undefined {
  if (!endpointCosts) return undefined;
  const cohorts = new Map<string, DailyEndpointCostRow[]>();
  for (const part of endpointCosts) {
    const key = cohortKey(part);
    const cohort = cohorts.get(key);
    if (cohort) cohort.push(part);
    else cohorts.set(key, [part]);
  }

  const usage = new Map<string, EndpointUsageRow>();
  for (const base of dailyCosts) {
    const key = cohortKey(base);
    const parts = cohorts.get(key);
    if (!base.date || !parts?.length) return undefined;
    cohorts.delete(key);
    const total = price(base);
    if (!safeCost(total)) return undefined;
    const splitCosts = parts.length === 1 ? [total] : parts.map(price);
    const splitTotal = splitCosts.reduce((sum, cost) => sum + cost, 0);
    const reconciles =
      splitCosts.every(safeCost) &&
      Math.abs(splitTotal - total) <= Math.max(1e-12, Number.EPSILON * 16 * total);
    const provider = safeIdentity(base.provider);
    const rawModel = safeIdentity(base.model);
    for (const [index, part] of parts.entries()) {
      if (
        !safeCount(part.requests) ||
        !safeCount(part.totalTokens) ||
        (part.successfulRequests !== null &&
          (!safeCount(part.successfulRequests) || part.successfulRequests > part.requests))
      )
        return undefined;
      const endpoint = reconciles ? part.endpoint : null;
      const id = JSON.stringify([endpoint, provider, rawModel]);
      const row = usage.get(id) ?? {
        endpoint,
        provider,
        rawModel,
        requests: 0,
        totalTokens: 0,
        cost: 0,
        successfulRequests: 0,
      };
      row.requests += part.requests;
      row.totalTokens += part.totalTokens;
      row.cost += reconciles ? splitCosts[index] : index === 0 ? total : 0;
      row.successfulRequests =
        row.successfulRequests === null || part.successfulRequests === null
          ? null
          : row.successfulRequests + part.successfulRequests;
      usage.set(id, row);
      if (usage.size > MAX_ROWS) return undefined;
    }
  }
  if (cohorts.size) return undefined;
  const rows = [...usage.values()]
    .filter((row) => row.requests > 0 || row.totalTokens > 0 || row.cost > 0)
    .map((row) => ({ ...row, cost: roundCost(row.cost) }));
  if (
    rows.some(
      (row) =>
        !safeCount(row.requests) ||
        row.requests === 0 ||
        !safeCount(row.totalTokens) ||
        !safeCost(row.cost)
    )
  )
    return undefined;
  const sum = (field: "requests" | "totalTokens" | "cost") =>
    rows.reduce((total, row) => total + row[field], 0);
  const rounding = (rows.length + 1) * 0.0000005 + Number.EPSILON * 16;
  if (
    sum("requests") !== summary.totalRequests ||
    sum("totalTokens") !== summary.totalTokens ||
    Math.abs(sum("cost") - summary.totalCost) > rounding
  )
    return undefined;
  return {
    version: 1,
    rows: rows.sort(
      (a, b) =>
        a.provider.localeCompare(b.provider) ||
        a.rawModel.localeCompare(b.rawModel) ||
        (a.endpoint ?? "").localeCompare(b.endpoint ?? "")
    ),
  };
}
