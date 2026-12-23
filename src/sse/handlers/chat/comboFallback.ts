import type {
  ComboLike,
  HandleComboChatOptions,
} from "@omniroute/open-sse/services/combo/types.ts";
import {
  currentAttemptConfirmedOverload,
  isConfirmedOverloadModelStep,
  runConfirmedOverloadFallback,
  usesConfirmedOverloadFallback,
} from "@omniroute/open-sse/utils/confirmedOverloadFallback.ts";
import { isMarkedLocalProcessPressureResponse } from "@omniroute/open-sse/utils/localPressureResponse.ts";
import { isNoReplayResponse } from "@omniroute/open-sse/utils/noReplayResponse.ts";

export { usesConfirmedOverloadFallback } from "@omniroute/open-sse/utils/confirmedOverloadFallback.ts";

/** A confirmed upstream overload does not establish that the credential is unusable. */
export function shouldReturnConfirmedOverload(status: number): boolean {
  return status === 503 && currentAttemptConfirmedOverload();
}

export function dispatchComboWithOverloadFallback(
  dispatch: (options: HandleComboChatOptions) => Promise<Response>,
  options: HandleComboChatOptions & { correlationId?: string }
): Promise<Response> {
  const confirmedOverload = usesConfirmedOverloadFallback(options.combo);
  const comboStartedAt = confirmedOverload ? (options.comboStartedAt ?? Date.now()) : undefined;
  return runConfirmedOverloadFallback(
    options.combo,
    (combo, leg) =>
      dispatch({
        ...options,
        combo,
        ...(comboStartedAt != null ? { comboStartedAt } : {}),
        fallbackAttemptOffset: confirmedOverload && leg.backup ? 1 : 0,
      }),
    options.signal
  );
}

/**
 * A reasoning policy may remove one target from a valid stored pair before
 * dispatch. That is a per-request eligibility result, not a malformed stored
 * plan: let the surviving target run normally instead of failing the runtime
 * plan-shape guard with 400.
 */
export function filterConfirmedOverloadFallbackForReasoning(
  original: ComboLike,
  filtered: ComboLike
): ComboLike {
  if (!usesConfirmedOverloadFallback(original)) return filtered;
  const originalModels = original.models;
  const validPlan =
    (original.strategy == null || original.strategy === "priority") &&
    Array.isArray(originalModels) &&
    originalModels.length === 2 &&
    originalModels.every(isConfirmedOverloadModelStep);
  if (!validPlan) return filtered;
  if (Array.isArray(filtered.models) && filtered.models.length === 2) return filtered;
  return {
    ...filtered,
    config: {
      ...(filtered.config ?? {}),
      fallbackOnlyOnConfirmedOverload: false,
    },
  };
}

type GlobalFallbackOptions = {
  response: Response;
  settings: Record<string, unknown> | null;
  confirmedOverloadOnly: boolean;
  pinnedSessionAdmissionBlocked: boolean;
  foregroundDispatches: Array<{ upstreamDispatchedAt?: number | null }>;
};

/** Global fallback is only for eligible exhausted combos, not local or no-replay failures. */
export function resolveGlobalComboFallbackModel({
  response,
  settings,
  confirmedOverloadOnly,
  pinnedSessionAdmissionBlocked,
  foregroundDispatches,
}: GlobalFallbackOptions): string | null {
  if (response.ok || confirmedOverloadOnly || ![502, 503].includes(response.status)) return null;
  // A capacity refusal without a foreground dispatch must not escape the pool.
  if (
    pinnedSessionAdmissionBlocked &&
    !foregroundDispatches.some((s) => s.upstreamDispatchedAt != null)
  )
    return null;
  if (isMarkedLocalProcessPressureResponse(response) || isNoReplayResponse(response)) return null;
  const model = settings?.globalFallbackModel;
  return typeof model === "string" ? model.trim() || null : null;
}
