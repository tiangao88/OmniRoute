import { z } from "zod";
import { PROVIDER_ID_TO_ALIAS } from "@omniroute/open-sse/config/providerModels";
import { evaluateAccessTokenAuth } from "@/server/authz/accessTokenAuth";
import { getOpenWebUiUsageRows, type OpenWebUiUsageRow } from "@/lib/db/openWebUiUsage";
import { getPricing } from "@/lib/db/settings";
import { computeUsageRowCost, type PricingResolutionContext } from "./analyticsPricing";
import { computeCostFromPricing, normalizeModelName } from "./costCalculator";
import { isCreditMeteredProvider } from "./creditMeteredProviders";
import { isFlatRateProvider } from "./flatRateProviders";
import { readOpenWebUiUsagePolicy } from "./openWebUiUsageActor";

const iso = z.iso
  .datetime({ precision: 3 })
  .refine((stamp) => Number.isFinite(Date.parse(stamp)) && new Date(stamp).toISOString() === stamp);
const querySchema = z
  .object({
    view: z.literal("endUserCosts"),
    startDate: iso,
    endDate: iso,
    timeZone: z.enum(["UTC", "Europe/Paris"]),
  })
  .strict();
const maxWindowMs = 92 * 24 * 60 * 60 * 1000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const readTokenId = /^tok_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const maxUserGroups = 1001; // Includes one possible unattributed group.
type ReportGroup = {
  userId: string | null;
  requests: number;
  requestsWithoutCost: number;
  costUsd: number;
};

function response(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

function parseQuery(url: URL) {
  if (url.search.length > 512) return null;
  const entries = [...url.searchParams.entries()];
  if (entries.length !== 4 || new Set(entries.map(([name]) => name)).size !== 4) return null;
  const result = querySchema.safeParse(Object.fromEntries(entries));
  if (!result.success) return null;
  const { startDate, endDate } = result.data;
  const span = Date.parse(endDate) - Date.parse(startDate);
  return span >= 0 && span <= maxWindowMs ? result.data : null;
}

function shouldPriceTokens(row: OpenWebUiUsageRow): boolean {
  return (
    !isCreditMeteredProvider(row.provider) &&
    (row.billingUnit === null || row.billingUnit === "token") &&
    !["/rerank", "/v1/rerank"].includes(row.endpoint ?? "") &&
    [
      row.promptTokens,
      row.completionTokens,
      row.cacheReadTokens,
      row.cacheCreationTokens,
      row.reasoningTokens,
    ].some((value) => typeof value === "number" && value > 0)
  );
}

async function loadReport(rows: OpenWebUiUsageRow[]): Promise<ReportGroup[]> {
  const groups = new Map<string | null, ReportGroup>();
  const raw = (await getPricing()) as Record<string, Record<string, Record<string, unknown>>>;
  const prices = Object.fromEntries(
    Object.entries(raw || {}).map(([provider, models]) => [
      provider.toLowerCase(),
      Object.fromEntries(
        Object.entries(models || {}).map(([model, tariff]) => [model.toLowerCase(), tariff])
      ),
    ])
  );
  const pricingContext: PricingResolutionContext = {
    cache: new Map(),
    reverseAlias: { ...PROVIDER_ID_TO_ALIAS },
  };
  for (const row of rows) {
    const userId = uuid.test(row.userId ?? "") ? row.userId : null;
    let group = groups.get(userId);
    if (!group) {
      if (groups.size >= maxUserGroups) throw new Error("Too many reporting groups");
      group = { userId, requests: 0, requestsWithoutCost: 0, costUsd: 0 };
      groups.set(userId, group);
    }
    let costUsd = 0;
    if (!isFlatRateProvider(row.provider)) {
      costUsd =
        row.storedCost ??
        (shouldPriceTokens(row)
          ? computeUsageRowCost(
              row,
              prices,
              PROVIDER_ID_TO_ALIAS,
              normalizeModelName,
              computeCostFromPricing,
              true,
              pricingContext
            )
          : 0);
    }
    group.requests++;
    if (Number.isFinite(costUsd) && costUsd > 0) group.costUsd += costUsd;
    else group.requestsWithoutCost++;
    if (!Number.isFinite(group.costUsd)) throw new Error("Invalid usage cost");
  }
  return [...groups.values()].sort((left, right) => right.costUsd - left.costUsd);
}

/** Separate from public analytics and its cache: returns pseudonymous IDs to one reviewed reader. */
export async function getOpenWebUiUsageReport(request: Request, url: URL): Promise<Response> {
  if (request.method !== "GET") return response({ error: "Method not allowed" }, 405);
  const policy = readOpenWebUiUsagePolicy();
  const tokenId = process.env.OPENWEBUI_USAGE_REPORTING_TOKEN_ID;
  if (!policy || !tokenId || !readTokenId.test(tokenId))
    return response({ error: "Not found" }, 404);
  const auth = evaluateAccessTokenAuth(request);
  if (auth.kind === "error") return response({ error: "Reporting unavailable" }, 503);
  if (auth.kind === "absent" || auth.kind === "invalid")
    return response({ error: "Authentication required" }, 401);
  if (auth.kind !== "ok" || auth.scope !== "read" || auth.id !== tokenId)
    return response({ error: "Reporting access denied" }, 403);
  const query = parseQuery(url);
  if (!query) return response({ error: "Invalid reporting period or time zone" }, 400);
  const { startDate, endDate, timeZone } = query;
  try {
    const rows = await loadReport(getOpenWebUiUsageRows(policy.keyIds, startDate, endDate));
    return response({
      schemaVersion: "pmoc.agent-user-costs/1",
      currency: "USD",
      scope: "configured-agent-keys",
      coverage: "retained-raw-rows",
      window: { start: startDate, end: endDate, timeZone },
      rows,
    });
  } catch {
    // Error details from local DB queries and credentials are not placed in logs or responses.
    return response({ error: "Reporting unavailable" }, 503);
  }
}
