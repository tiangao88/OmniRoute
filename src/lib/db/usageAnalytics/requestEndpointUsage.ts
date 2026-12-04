import { getDbInstance } from "../core";
import {
  getDailyCostRows,
  getDailyUsage,
  getUsageSummary,
  UNIFIED_COST_TOKEN_SUMS,
  type DailyCostRow,
} from "../usageAnalytics";
import { reportingDaySql, type ReportingTimeOptions } from "./reportingTime";
import type { UnifiedSourceResult } from "./sources";

const MAX_COST_PARTITIONS = 20_000;

// Exact labels stored by the request accounting paths. Arbitrary URLs,
// parameters, and compatibility aliases with embedded keys never leave SQL.
const recordedRoutes: Array<[string, ...string[]]> = [
  ["chat/completions"],
  ["responses"],
  ["messages"],
  ["embeddings"],
  ["ocr"],
  ["rerank"],
  ["images/generations", "image-generation", "images-generations"],
  ["images/edits", "image-edits"],
  ["audio/transcriptions", "audio-transcriptions"],
  ["audio/speech", "audio-speech"],
];
const SAFE_ENDPOINT_SQL = `CASE ${recordedRoutes
  .map(([route, ...aliases]) => {
    const labels = [route, `/${route}`, `/v1/${route}`, ...aliases];
    return `WHEN request_endpoint IN (${labels.map((label) => `'${label}'`).join(",")}) THEN '/v1/${route}'`;
  })
  .join(" ")} ELSE NULL END`;

export interface DailyEndpointCostRow extends DailyCostRow {
  endpoint: string | null;
  requests: number;
  totalTokens: number;
  successfulRequests: number | null;
}

function getDailyEndpointCostRows(
  { unifiedSource, unifiedParams }: UnifiedSourceResult,
  reporting: ReportingTimeOptions
): DailyEndpointCostRow[] | undefined {
  const day = reportingDaySql(reporting);
  const rows = getDbInstance()
    .prepare(
      `
      SELECT
        ${day} as date,
        LOWER(provider) as provider,
        LOWER(model) as model,
        COALESCE(NULLIF(service_tier, ''), 'standard') as serviceTier,
        ${SAFE_ENDPOINT_SQL} as safeEndpoint,
        COALESCE(SUM(requests), 0) as requests,
        COALESCE(SUM(tokens_input + tokens_output), 0) as totalTokens,
        CASE WHEN MAX(is_aggregated) > 0 OR SUM(CASE WHEN success IN (0, 1) THEN 0 ELSE 1 END) > 0
          THEN NULL ELSE SUM(CASE WHEN success = 1 THEN requests ELSE 0 END) END as successfulRequests,
        COALESCE(SUM(tokens_input), 0) as promptTokens,
        COALESCE(SUM(tokens_output), 0) as completionTokens,
        COALESCE(SUM(tokens_cache_read), 0) as cacheReadTokens,
        COALESCE(SUM(tokens_cache_creation), 0) as cacheCreationTokens,
        COALESCE(SUM(tokens_reasoning), 0) as reasoningTokens,
        COALESCE(SUM(stored_cost), 0.0) as storedCost,
        MAX(is_aggregated) as isAggregated,
        ${UNIFIED_COST_TOKEN_SUMS}
      FROM ${unifiedSource} AS _u
      GROUP BY ${day}, LOWER(provider), LOWER(model), serviceTier, safeEndpoint
      LIMIT ${MAX_COST_PARTITIONS + 1}
    `
    )
    .all(unifiedParams) as Array<
    Omit<DailyEndpointCostRow, "endpoint"> & { safeEndpoint: string | null }
  >;
  if (rows.length > MAX_COST_PARTITIONS) return undefined;
  return rows.map(({ safeEndpoint, ...row }) => ({ ...row, endpoint: safeEndpoint }));
}

export function readUsageCostWindow(
  source: UnifiedSourceResult,
  reporting: ReportingTimeOptions,
  includeRequestEndpointUsage: boolean
) {
  const { unifiedSource, unifiedParams } = source;
  const read = () => ({
    summaryRow: getUsageSummary(unifiedSource, unifiedParams),
    dailyRows: getDailyUsage(unifiedSource, unifiedParams, reporting),
    dailyCostRows: getDailyCostRows(unifiedSource, unifiedParams, reporting),
    endpointCostRows: includeRequestEndpointUsage
      ? getDailyEndpointCostRows(source, reporting)
      : undefined,
  });
  // Only the opt-in path needs a common SQLite read snapshot for the projection
  // and its authoritative summary, time buckets and cost cohorts.
  return includeRequestEndpointUsage ? getDbInstance().transaction(read)() : read();
}
