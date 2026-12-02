import { resolvePricingRow } from "./costCalculator";
import { saveRequestUsage } from "./usageHistory";

type JsonRecord = Record<string, unknown>;

const record = (value: unknown): JsonRecord | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;

/** Match the actual request URL, never a user-controlled node alias. */
export function isOpenRouterRerankUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      ["https://openrouter.ai", "https://eu.openrouter.ai"].includes(url.origin) &&
      !url.username &&
      !url.password &&
      url.pathname === "/api/v1/rerank"
    );
  } catch {
    return false;
  }
}

export function readRerankSearchUnits(response: unknown): number | null {
  const raw = record(response);
  const usage = record(raw?.usage);
  const billed = record(record(raw?.meta)?.billed_units);
  // OpenRouter reports usage.search_units; direct Cohere reports meta.billed_units.
  const units = usage?.search_units ?? billed?.search_units;
  return typeof units === "number" && Number.isSafeInteger(units) && units >= 0 ? units : null;
}

/** Only explicitly published search-unit tariffs may price a rerank call. */
export async function resolveRerankUsdTariff(
  provider: string,
  model: string
): Promise<number | null> {
  const pricing = record(await resolvePricingRow(provider, model));
  const rate = pricing?.search_unit_cost ?? pricing?.input_cost_per_query;
  if (typeof rate === "number" && Number.isFinite(rate) && rate >= 0) return rate;
  // Default Cohere Rerank 3.5 tariff (including the EU endpoint), checked 2026-12-02:
  // https://openrouter.ai/cohere/rerank-v3.5. A configured tariff takes precedence.
  return provider === "openrouter" && model === "cohere/rerank-v3.5" ? 0.002 : null;
}

type RerankUsageReceipt = {
  provider: string;
  model: string;
  upstreamUrl: string;
  response: unknown;
  apiKeyId?: string | null;
  apiKeyName?: string | null;
  connectionId?: string | null;
  startTime: number;
};

/** One usage-history row for a successful physical request, no separate budget debit. */
export async function recordRerankRequest(input: RerankUsageReceipt): Promise<number | null> {
  const provider = isOpenRouterRerankUrl(input.upstreamUrl) ? "openrouter" : input.provider;
  const searchUnits = readRerankSearchUnits(input.response);
  let unitPriceUsd: number | null = null;
  if (searchUnits !== null) {
    try {
      unitPriceUsd = await resolveRerankUsdTariff(provider, input.model);
    } catch {
      console.error("[Rerank accounting] Pricing lookup failed");
    }
  }
  const cost = searchUnits !== null && unitPriceUsd !== null ? searchUnits * unitPriceUsd : null;
  const costUsd = cost !== null && Number.isFinite(cost) ? cost : null;
  try {
    await saveRequestUsage(
      {
        provider,
        model: input.model,
        apiKeyId: input.apiKeyId,
        apiKeyName: input.apiKeyName,
        connectionId: input.connectionId,
        // Avoid repricing this modality with per-token chat tariffs.
        tokens: {},
        endpoint: "/v1/rerank",
        status: "200",
        success: true,
        latencyMs: Date.now() - input.startTime,
        billingUnit: "search_unit",
        billingQuantity: searchUnits,
        billingUnitPriceUsd: unitPriceUsd,
        calculatedCostUsd: costUsd,
      },
      { deduplicate: false }
    );
  } catch {
    console.error("[Rerank accounting] Usage persistence failed");
  }
  return costUsd;
}
