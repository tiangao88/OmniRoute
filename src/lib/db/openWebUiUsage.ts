import { getDbInstance } from "./core";

export type OpenWebUiUsageRow = {
  userId: string | null;
  provider: string | null;
  model: string | null;
  serviceTier: string | null;
  storedCost: number | null;
  endpoint: string | null;
  billingUnit: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  reasoningTokens: number | null;
};

const rowLimit = 100_000;

/** Read the existing metered rows, scoped to stable key IDs and the exact time window. */
export function getOpenWebUiUsageRows(
  keyIds: ReadonlySet<string>,
  start: string,
  end: string
): OpenWebUiUsageRow[] {
  if (!keyIds.size || keyIds.size > 16) throw new Error("Invalid reporting key scope");
  const placeholders = [...keyIds].map(() => "?").join(",");
  const rows = getDbInstance()
    .prepare(
      `SELECT end_user_id AS userId, provider, model, service_tier AS serviceTier,
       COALESCE(provider_cost_usd, calculated_cost_usd) AS storedCost,
       endpoint, billing_unit AS billingUnit, tokens_input AS promptTokens,
       tokens_output AS completionTokens, tokens_cache_read AS cacheReadTokens,
       tokens_cache_creation AS cacheCreationTokens, tokens_reasoning AS reasoningTokens
     FROM usage_history
     WHERE api_key_id IN (${placeholders}) AND timestamp >= ? AND timestamp <= ?
     LIMIT ?`
    )
    .all(...keyIds, start, end, rowLimit + 1) as OpenWebUiUsageRow[];
  // An over-limit report is unavailable, never a partial report presented as complete.
  if (rows.length > rowLimit) throw new Error("Reporting window contains too many requests");
  return rows;
}
