import type { AgentLLMOverride } from "../models/project.js";

/** Default wait duration (ms) when a 429 response carries no explicit reset hint. */
export const DEFAULT_RATE_LIMIT_RETRY_MS = 30_000;

/** Default upper bound (ms) for inline wait-and-retry before suspending until reset. */
export const DEFAULT_MAX_COOLDOWN_WAIT_MS = 60_000;

export interface RateLimitInfo {
  resetAt?: string;
  retryAfterMs: number;
  source: "retry-after-header" | "reset-header" | "error-body" | "default";
}

export type ModelRouteDecision =
  | { action: "use_model"; model: string; isFallback: boolean }
  | { action: "wait_and_retry"; model: string; waitMs: number; resetAt?: string }
  | { action: "suspend_until_reset"; model: string; waitMs: number; resetAt?: string; reason: string };

export interface StageRoutingPolicy {
  primaryModel: string;
  fallbackModels?: readonly string[];
  allowFallbackOnRateLimit?: boolean;
  maxCooldownWaitMs?: number;
  sceneOverrides?: Readonly<Record<string, string>>;
}

export interface CooldownSnapshot {
  untilMs: number;
  resetAt?: string;
  remainingMs: number;
}

const ISO_TIMESTAMP_PATTERN =
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/;

const EXPLICIT_RESET_ISO_PATTERN =
  /(?:resets?\s+at|reset_at["']?\s*[:=]\s*["']?|resetAt["']?\s*[:=]\s*["']?|retry_after_at["']?\s*[:=]\s*["']?)\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i;

const HTTP_DATE_PATTERN =
  /^[A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+(?:GMT|UTC)$/;

const FULL_ISO_PATTERN =
  /^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;

const DURATION_FULL_PATTERN = /^(?:\s*\d+(?:\.\d+)?\s*(?:ms|s|m|h|d)\s*)+$/i;
const DURATION_TOKEN_PATTERN = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/gi;

const BODY_RATE_LIMIT_SIGNAL_PATTERN =
  /\b(?:rate[\s_-]?limit(?:ed)?|too\s+many\s+requests|quota\s+exceeded|resets?\s+at|reset_at|429)\b/i;

const BODY_RETRY_DURATION_PATTERN =
  /(?:retry[\s_-]?after|try\s+again\s+in|wait(?:\s+for)?)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:ond)?s?|m|min(?:ute)?s?|h|hours?)?/i;

const UNIT_TO_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function parseDurationStringMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !DURATION_FULL_PATTERN.test(trimmed)) {
    return null;
  }
  let totalMs = 0;
  let matchedAny = false;
  DURATION_TOKEN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DURATION_TOKEN_PATTERN.exec(trimmed)) !== null) {
    const value = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    const factor = UNIT_TO_MS[unit];
    if (!Number.isFinite(value) || value < 0 || factor === undefined) {
      return null;
    }
    totalMs += value * factor;
    matchedAny = true;
  }
  return matchedAny ? Math.round(totalMs) : null;
}

function parseStrictDateMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (!HTTP_DATE_PATTERN.test(trimmed) && !FULL_ISO_PATTERN.test(trimmed)) {
    return null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseRetryAfterHeader(
  header: string | null | undefined,
  nowMs: number,
): RateLimitInfo | null {
  if (!header) {
    return null;
  }
  const trimmed = header.trim();
  if (!trimmed) {
    return null;
  }

  // RFC 9110 Retry-After: delay-seconds (non-negative number).
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return null;
    }
    const retryAfterMs = Math.max(0, Math.round(seconds * 1_000));
    return {
      retryAfterMs,
      resetAt: new Date(nowMs + retryAfterMs).toISOString(),
      source: "retry-after-header",
    };
  }

  // RFC 9110 Retry-After: HTTP-date (or ISO timestamp).
  const targetMs = parseStrictDateMs(trimmed);
  if (targetMs !== null) {
    return {
      retryAfterMs: Math.max(0, targetMs - nowMs),
      resetAt: new Date(targetMs).toISOString(),
      source: "retry-after-header",
    };
  }

  return null;
}

function parseResetHeader(
  header: string | null | undefined,
  nowMs: number,
): RateLimitInfo | null {
  if (!header) {
    return null;
  }
  const trimmed = header.trim();
  if (!trimmed) {
    return null;
  }

  // Duration string such as "45s", "2m30s", "1h", "500ms".
  const durationMs = parseDurationStringMs(trimmed);
  if (durationMs !== null) {
    const retryAfterMs = Math.max(0, durationMs);
    return {
      retryAfterMs,
      resetAt: new Date(nowMs + retryAfterMs).toISOString(),
      source: "reset-header",
    };
  }

  // Numeric Unix epoch (seconds or milliseconds) or relative seconds.
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric < 0) {
      return null;
    }
    let targetMs: number;
    if (numeric >= 1e12) {
      // Unix epoch milliseconds (>= 2001-09-09).
      targetMs = Math.round(numeric);
    } else if (numeric >= 1e9) {
      // Unix epoch seconds (>= 2001-09-09).
      targetMs = Math.round(numeric * 1_000);
    } else {
      // Relative seconds.
      targetMs = nowMs + Math.round(numeric * 1_000);
    }
    return {
      retryAfterMs: Math.max(0, targetMs - nowMs),
      resetAt: new Date(targetMs).toISOString(),
      source: "reset-header",
    };
  }

  // RFC 3339 / ISO 8601 or HTTP-date reset timestamp.
  const targetMs = parseStrictDateMs(trimmed);
  if (targetMs !== null) {
    return {
      retryAfterMs: Math.max(0, targetMs - nowMs),
      resetAt: new Date(targetMs).toISOString(),
      source: "reset-header",
    };
  }

  return null;
}

function normalizeRetryUnitToMs(rawUnit: string | undefined): number {
  if (!rawUnit) {
    return 1_000;
  }
  const lower = rawUnit.toLowerCase();
  if (lower.startsWith("ms") || lower.startsWith("millisecond")) return 1;
  if (lower.startsWith("s")) return 1_000;
  if (lower.startsWith("m")) return 60_000;
  if (lower.startsWith("h")) return 3_600_000;
  return 1_000;
}

function parseErrorBody(
  errorBody: string | undefined,
  status: number | undefined,
  nowMs: number,
): RateLimitInfo | null {
  if (!errorBody) {
    return null;
  }

  // Explicit reset timestamp phrases (e.g. "Your limit resets at 2026-11-30T13:05:08.401Z").
  const explicitMatch = EXPLICIT_RESET_ISO_PATTERN.exec(errorBody);
  if (explicitMatch?.[1]) {
    const targetMs = Date.parse(explicitMatch[1]);
    if (Number.isFinite(targetMs)) {
      return {
        retryAfterMs: Math.max(0, targetMs - nowMs),
        resetAt: new Date(targetMs).toISOString(),
        source: "error-body",
      };
    }
  }

  const hasRateLimitSignal = status === 429 || BODY_RATE_LIMIT_SIGNAL_PATTERN.test(errorBody);
  if (!hasRateLimitSignal) {
    return null;
  }

  // Any ISO timestamp inside a rate-limited response body.
  const genericIsoMatch = ISO_TIMESTAMP_PATTERN.exec(errorBody);
  if (genericIsoMatch?.[0]) {
    const targetMs = Date.parse(genericIsoMatch[0]);
    if (Number.isFinite(targetMs)) {
      return {
        retryAfterMs: Math.max(0, targetMs - nowMs),
        resetAt: new Date(targetMs).toISOString(),
        source: "error-body",
      };
    }
  }

  // Inline duration hints like "try again in 45s" or "retry_after: 120".
  const retryDurationMatch = BODY_RETRY_DURATION_PATTERN.exec(errorBody);
  if (retryDurationMatch?.[1]) {
    const value = Number(retryDurationMatch[1]);
    if (Number.isFinite(value) && value >= 0) {
      const factor = normalizeRetryUnitToMs(retryDurationMatch[2]);
      const retryAfterMs = Math.max(0, Math.round(value * factor));
      return {
        retryAfterMs,
        resetAt: new Date(nowMs + retryAfterMs).toISOString(),
        source: "error-body",
      };
    }
  }

  return null;
}

/**
 * Parse rate-limit reset timing from HTTP status, headers, and error body.
 * Returns `null` when the response is not 429 and carries no rate-limit signal.
 */
export function parseRateLimitReset(params: {
  status?: number;
  retryAfterHeader?: string | null;
  resetHeader?: string | null;
  errorBody?: string;
  nowMs?: number;
}): RateLimitInfo | null {
  const nowMs = params.nowMs ?? Date.now();

  const fromRetryAfter = parseRetryAfterHeader(params.retryAfterHeader, nowMs);
  if (fromRetryAfter) {
    return fromRetryAfter;
  }

  const fromResetHeader = parseResetHeader(params.resetHeader, nowMs);
  if (fromResetHeader) {
    return fromResetHeader;
  }

  const fromBody = parseErrorBody(params.errorBody, params.status, nowMs);
  if (fromBody) {
    return fromBody;
  }

  if (params.status === 429) {
    return {
      retryAfterMs: DEFAULT_RATE_LIMIT_RETRY_MS,
      resetAt: new Date(nowMs + DEFAULT_RATE_LIMIT_RETRY_MS).toISOString(),
      source: "default",
    };
  }

  return null;
}

/**
 * Tracks per-model rate-limit cooldowns and routes stage requests across
 * primary models, scene overrides, optional fallbacks, or suspend decisions.
 */
export class ModelRoutingController {
  private readonly now: () => number;
  private readonly cooldowns = new Map<string, { untilMs: number; resetAt?: string }>();

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now());
  }

  resolveTargetModel(policy: StageRoutingPolicy, sceneType?: string): string {
    if (sceneType) {
      const sceneModel = policy.sceneOverrides?.[sceneType];
      if (sceneModel && sceneModel.trim().length > 0) {
        return sceneModel;
      }
    }
    return policy.primaryModel;
  }

  markRateLimited(model: string, info: RateLimitInfo): void {
    const untilMs = this.now() + Math.max(0, info.retryAfterMs);
    this.cooldowns.set(model, {
      untilMs,
      ...(info.resetAt !== undefined ? { resetAt: info.resetAt } : {}),
    });
  }

  getCooldownInfo(model: string): CooldownSnapshot | undefined {
    const entry = this.cooldowns.get(model);
    if (!entry) {
      return undefined;
    }
    const remainingMs = entry.untilMs - this.now();
    if (remainingMs <= 0) {
      this.cooldowns.delete(model);
      return undefined;
    }
    return {
      untilMs: entry.untilMs,
      ...(entry.resetAt !== undefined ? { resetAt: entry.resetAt } : {}),
      remainingMs,
    };
  }

  isCoolingDown(model: string): boolean {
    return this.getCooldownInfo(model) !== undefined;
  }

  clearCooldown(model: string): void {
    this.cooldowns.delete(model);
  }

  decideRoute(policy: StageRoutingPolicy, sceneType?: string): ModelRouteDecision {
    const preferred = this.resolveTargetModel(policy, sceneType);
    const preferredCooldown = this.getCooldownInfo(preferred);

    if (!preferredCooldown) {
      return { action: "use_model", model: preferred, isFallback: false };
    }

    const allowFallback = policy.allowFallbackOnRateLimit !== false;
    const fallbacks = policy.fallbackModels ?? [];

    if (allowFallback && fallbacks.length > 0) {
      for (const candidate of fallbacks) {
        if (candidate !== preferred && !this.isCoolingDown(candidate)) {
          return { action: "use_model", model: candidate, isFallback: true };
        }
      }
    }

    // Determine which cooled-down model can resume soonest. When fallback on
    // rate limit is disabled (e.g., to prevent prose style drift), stay strictly
    // pinned to the preferred model.
    let waitModel = preferred;
    let waitCooldown = preferredCooldown;

    if (allowFallback && fallbacks.length > 0) {
      for (const candidate of fallbacks) {
        const fbCooldown = this.getCooldownInfo(candidate);
        if (fbCooldown && fbCooldown.remainingMs < waitCooldown.remainingMs) {
          waitModel = candidate;
          waitCooldown = fbCooldown;
        }
      }
    }

    const maxWaitMs = policy.maxCooldownWaitMs ?? DEFAULT_MAX_COOLDOWN_WAIT_MS;
    if (waitCooldown.remainingMs <= maxWaitMs) {
      return {
        action: "wait_and_retry",
        model: waitModel,
        waitMs: waitCooldown.remainingMs,
        ...(waitCooldown.resetAt !== undefined ? { resetAt: waitCooldown.resetAt } : {}),
      };
    }

    const resetSuffix = waitCooldown.resetAt ? ` (resets at ${waitCooldown.resetAt})` : "";
    let reason: string;
    if (!allowFallback) {
      reason =
        `Model "${waitModel}" is rate-limited for ${waitCooldown.remainingMs}ms ` +
        `(exceeds maxCooldownWaitMs=${maxWaitMs}ms) and fallback on rate limit is disabled to prevent style drift${resetSuffix}.`;
    } else if (fallbacks.length > 0) {
      reason =
        `Model "${preferred}" and all fallback models (${fallbacks.join(", ")}) are rate-limited; ` +
        `earliest reset is "${waitModel}" in ${waitCooldown.remainingMs}ms (exceeds maxCooldownWaitMs=${maxWaitMs}ms)${resetSuffix}.`;
    } else {
      reason =
        `Model "${waitModel}" is rate-limited for ${waitCooldown.remainingMs}ms ` +
        `(exceeds maxCooldownWaitMs=${maxWaitMs}ms) with no fallback models configured${resetSuffix}.`;
    }

    return {
      action: "suspend_until_reset",
      model: waitModel,
      waitMs: waitCooldown.remainingMs,
      ...(waitCooldown.resetAt !== undefined ? { resetAt: waitCooldown.resetAt } : {}),
      reason,
    };
  }
}

/**
 * Convert a project `modelOverrides` entry (string or `AgentLLMOverride`) into
 * a normalized `StageRoutingPolicy`.
 */
export function overrideToRoutingPolicy(
  override: string | AgentLLMOverride | undefined,
  defaultModel: string,
): StageRoutingPolicy {
  if (override === undefined) {
    return { primaryModel: defaultModel };
  }

  if (typeof override === "string") {
    const trimmed = override.trim();
    return { primaryModel: trimmed.length > 0 ? trimmed : defaultModel };
  }

  const policy: StageRoutingPolicy = {
    primaryModel: override.model.trim().length > 0 ? override.model : defaultModel,
  };
  if (override.fallbackModels !== undefined) {
    policy.fallbackModels = [...override.fallbackModels];
  }
  if (override.allowFallbackOnRateLimit !== undefined) {
    policy.allowFallbackOnRateLimit = override.allowFallbackOnRateLimit;
  }
  if (override.maxCooldownWaitMs !== undefined) {
    policy.maxCooldownWaitMs = override.maxCooldownWaitMs;
  }
  if (override.sceneOverrides !== undefined) {
    policy.sceneOverrides = { ...override.sceneOverrides };
  }
  return policy;
}
