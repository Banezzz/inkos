import { describe, expect, it } from "vitest";
import type { AgentLLMOverride } from "../models/project.js";
import {
  DEFAULT_RATE_LIMIT_RETRY_MS,
  ModelRoutingController,
  overrideToRoutingPolicy,
  parseRateLimitReset,
  type StageRoutingPolicy,
} from "../llm/rate-limit-policy.js";

const BASE_NOW = Date.parse("2026-11-30T13:00:00.000Z");

describe("parseRateLimitReset", () => {
  it("parses Retry-After header in integer and fractional seconds", () => {
    const intResult = parseRateLimitReset({
      status: 429,
      retryAfterHeader: "45",
      nowMs: BASE_NOW,
    });
    expect(intResult).toEqual({
      retryAfterMs: 45_000,
      resetAt: "2026-11-30T13:00:45.000Z",
      source: "retry-after-header",
    });

    const floatResult = parseRateLimitReset({
      status: 429,
      retryAfterHeader: "1.5",
      nowMs: BASE_NOW,
    });
    expect(floatResult).toEqual({
      retryAfterMs: 1_500,
      resetAt: "2026-11-30T13:00:01.500Z",
      source: "retry-after-header",
    });
  });

  it("parses Retry-After header as HTTP-date and clamps past dates to 0", () => {
    const future = parseRateLimitReset({
      status: 429,
      retryAfterHeader: "Mon, 30 Nov 2026 13:02:30 GMT",
      nowMs: BASE_NOW,
    });
    expect(future).toEqual({
      retryAfterMs: 150_000,
      resetAt: "2026-11-30T13:02:30.000Z",
      source: "retry-after-header",
    });

    const past = parseRateLimitReset({
      status: 429,
      retryAfterHeader: "Mon, 30 Nov 2026 12:55:00 GMT",
      nowMs: BASE_NOW,
    });
    expect(past).toEqual({
      retryAfterMs: 0,
      resetAt: "2026-11-30T12:55:00.000Z",
      source: "retry-after-header",
    });
  });

  it("parses x-ratelimit-reset header as Unix epoch seconds, Unix epoch ms, duration strings, and ISO timestamps", () => {
    const epochSeconds = String(Math.floor((BASE_NOW + 90_000) / 1_000));
    expect(
      parseRateLimitReset({
        status: 429,
        resetHeader: epochSeconds,
        nowMs: BASE_NOW,
      }),
    ).toEqual({
      retryAfterMs: 90_000,
      resetAt: "2026-11-30T13:01:30.000Z",
      source: "reset-header",
    });

    const epochMs = String(BASE_NOW + 12_345);
    expect(
      parseRateLimitReset({
        status: 429,
        resetHeader: epochMs,
        nowMs: BASE_NOW,
      }),
    ).toEqual({
      retryAfterMs: 12_345,
      resetAt: "2026-11-30T13:00:12.345Z",
      source: "reset-header",
    });

    expect(
      parseRateLimitReset({
        status: 429,
        resetHeader: "45s",
        nowMs: BASE_NOW,
      }),
    ).toEqual({
      retryAfterMs: 45_000,
      resetAt: "2026-11-30T13:00:45.000Z",
      source: "reset-header",
    });

    expect(
      parseRateLimitReset({
        status: 429,
        resetHeader: "2m30s",
        nowMs: BASE_NOW,
      }),
    ).toEqual({
      retryAfterMs: 150_000,
      resetAt: "2026-11-30T13:02:30.000Z",
      source: "reset-header",
    });

    expect(
      parseRateLimitReset({
        status: 429,
        resetHeader: "1h",
        nowMs: BASE_NOW,
      }),
    ).toEqual({
      retryAfterMs: 3_600_000,
      resetAt: "2026-11-30T14:00:00.000Z",
      source: "reset-header",
    });

    expect(
      parseRateLimitReset({
        status: 429,
        resetHeader: "2026-11-30T13:05:08.401Z",
        nowMs: BASE_NOW,
      }),
    ).toEqual({
      retryAfterMs: 308_401,
      resetAt: "2026-11-30T13:05:08.401Z",
      source: "reset-header",
    });
  });

  it("parses ISO reset timestamps inside error messages", () => {
    const body =
      "Rate limit reached. Your limit resets at 2026-11-30T13:05:08.401Z. Please retry later.";
    expect(
      parseRateLimitReset({
        status: 429,
        errorBody: body,
        nowMs: BASE_NOW,
      }),
    ).toEqual({
      retryAfterMs: 308_401,
      resetAt: "2026-11-30T13:05:08.401Z",
      source: "error-body",
    });

    const jsonBody = JSON.stringify({
      error: {
        message: "Quota exhausted",
        reset_at: "2026-11-30T13:10:00.000Z",
      },
    });
    expect(
      parseRateLimitReset({
        errorBody: jsonBody,
        nowMs: BASE_NOW,
      }),
    ).toEqual({
      retryAfterMs: 600_000,
      resetAt: "2026-11-30T13:10:00.000Z",
      source: "error-body",
    });
  });

  it("clamps past error-body timestamps to non-negative retryAfterMs", () => {
    const result = parseRateLimitReset({
      status: 429,
      errorBody: "Your limit resets at 2026-11-30T12:59:00.000Z",
      nowMs: BASE_NOW,
    });
    expect(result).toEqual({
      retryAfterMs: 0,
      resetAt: "2026-11-30T12:59:00.000Z",
      source: "error-body",
    });
  });

  it("prioritizes Retry-After > resetHeader > errorBody > default", () => {
    const fromRetryAfter = parseRateLimitReset({
      status: 429,
      retryAfterHeader: "10",
      resetHeader: "2m",
      errorBody: "Your limit resets at 2026-11-30T13:05:08.401Z",
      nowMs: BASE_NOW,
    });
    expect(fromRetryAfter?.source).toBe("retry-after-header");
    expect(fromRetryAfter?.retryAfterMs).toBe(10_000);

    const fromReset = parseRateLimitReset({
      status: 429,
      retryAfterHeader: "invalid-value",
      resetHeader: "2m",
      errorBody: "Your limit resets at 2026-11-30T13:05:08.401Z",
      nowMs: BASE_NOW,
    });
    expect(fromReset?.source).toBe("reset-header");
    expect(fromReset?.retryAfterMs).toBe(120_000);
  });

  it("returns default info for 429 without reset hints and null for non-429 without signals", () => {
    const bare429 = parseRateLimitReset({
      status: 429,
      nowMs: BASE_NOW,
    });
    expect(bare429).toEqual({
      retryAfterMs: DEFAULT_RATE_LIMIT_RETRY_MS,
      resetAt: new Date(BASE_NOW + DEFAULT_RATE_LIMIT_RETRY_MS).toISOString(),
      source: "default",
    });

    expect(
      parseRateLimitReset({
        status: 500,
        errorBody: "Internal server error occurred at 2026-11-30T13:05:08.401Z",
        nowMs: BASE_NOW,
      }),
    ).toBeNull();

    expect(parseRateLimitReset({ status: 200, nowMs: BASE_NOW })).toBeNull();
    expect(parseRateLimitReset({ nowMs: BASE_NOW })).toBeNull();
  });
});

describe("ModelRoutingController", () => {
  it("resolves target model using sceneOverrides before primaryModel", () => {
    const controller = new ModelRoutingController({ now: () => BASE_NOW });
    const policy: StageRoutingPolicy = {
      primaryModel: "claude-sonnet-4",
      sceneOverrides: {
        action: "gpt-5",
        romance: "claude-opus-4",
      },
    };

    expect(controller.resolveTargetModel(policy)).toBe("claude-sonnet-4");
    expect(controller.resolveTargetModel(policy, "mystery")).toBe("claude-sonnet-4");
    expect(controller.resolveTargetModel(policy, "action")).toBe("gpt-5");
    expect(controller.resolveTargetModel(policy, "romance")).toBe("claude-opus-4");
  });

  it("tracks cooldown lifecycle, expiration, and manual clear", () => {
    let clock = BASE_NOW;
    const controller = new ModelRoutingController({ now: () => clock });

    expect(controller.isCoolingDown("model-a")).toBe(false);
    expect(controller.getCooldownInfo("model-a")).toBeUndefined();

    controller.markRateLimited("model-a", {
      retryAfterMs: 30_000,
      resetAt: "2026-11-30T13:00:30.000Z",
      source: "retry-after-header",
    });

    expect(controller.isCoolingDown("model-a")).toBe(true);
    expect(controller.getCooldownInfo("model-a")).toEqual({
      untilMs: BASE_NOW + 30_000,
      resetAt: "2026-11-30T13:00:30.000Z",
      remainingMs: 30_000,
    });

    clock += 10_000;
    expect(controller.getCooldownInfo("model-a")?.remainingMs).toBe(20_000);

    clock += 20_000;
    expect(controller.isCoolingDown("model-a")).toBe(false);
    expect(controller.getCooldownInfo("model-a")).toBeUndefined();

    controller.markRateLimited("model-b", {
      retryAfterMs: 60_000,
      source: "default",
    });
    expect(controller.isCoolingDown("model-b")).toBe(true);
    controller.clearCooldown("model-b");
    expect(controller.isCoolingDown("model-b")).toBe(false);
  });

  it("falls back to the first available fallback model when allowed", () => {
    const controller = new ModelRoutingController({ now: () => BASE_NOW });
    const policy: StageRoutingPolicy = {
      primaryModel: "primary-model",
      fallbackModels: ["fallback-1", "fallback-2"],
      allowFallbackOnRateLimit: true,
    };

    expect(controller.decideRoute(policy)).toEqual({
      action: "use_model",
      model: "primary-model",
      isFallback: false,
    });

    controller.markRateLimited("primary-model", {
      retryAfterMs: 120_000,
      resetAt: "2026-11-30T13:02:00.000Z",
      source: "error-body",
    });

    expect(controller.decideRoute(policy)).toEqual({
      action: "use_model",
      model: "fallback-1",
      isFallback: true,
    });

    controller.markRateLimited("fallback-1", {
      retryAfterMs: 90_000,
      source: "retry-after-header",
    });

    expect(controller.decideRoute(policy)).toEqual({
      action: "use_model",
      model: "fallback-2",
      isFallback: true,
    });
  });

  it("respects allowFallbackOnRateLimit=false to prevent style drift and chooses wait_and_retry vs suspend_until_reset", () => {
    let clock = BASE_NOW;
    const controller = new ModelRoutingController({ now: () => clock });
    const policy: StageRoutingPolicy = {
      primaryModel: "writer-opus",
      fallbackModels: ["writer-sonnet"],
      allowFallbackOnRateLimit: false,
      maxCooldownWaitMs: 60_000,
    };

    // Short cooldown -> wait_and_retry on preferred model (never falls back)
    controller.markRateLimited("writer-opus", {
      retryAfterMs: 45_000,
      resetAt: "2026-11-30T13:00:45.000Z",
      source: "retry-after-header",
    });

    expect(controller.decideRoute(policy)).toEqual({
      action: "wait_and_retry",
      model: "writer-opus",
      waitMs: 45_000,
      resetAt: "2026-11-30T13:00:45.000Z",
    });

    // Long cooldown -> suspend_until_reset with resetAt and explanation
    controller.markRateLimited("writer-opus", {
      retryAfterMs: 308_401,
      resetAt: "2026-11-30T13:05:08.401Z",
      source: "error-body",
    });

    const suspended = controller.decideRoute(policy);
    expect(suspended.action).toBe("suspend_until_reset");
    if (suspended.action === "suspend_until_reset") {
      expect(suspended.model).toBe("writer-opus");
      expect(suspended.waitMs).toBe(308_401);
      expect(suspended.resetAt).toBe("2026-11-30T13:05:08.401Z");
      expect(suspended.reason).toContain("writer-opus");
      expect(suspended.reason).toContain("2026-11-30T13:05:08.401Z");
    }

    // Once clock advances past reset, resumes primary model
    clock += 310_000;
    expect(controller.decideRoute(policy)).toEqual({
      action: "use_model",
      model: "writer-opus",
      isFallback: false,
    });
  });

  it("suspends or waits on earliest reset when all fallbacks are also cooling down", () => {
    const controller = new ModelRoutingController({ now: () => BASE_NOW });
    const policy: StageRoutingPolicy = {
      primaryModel: "model-a",
      fallbackModels: ["model-b"],
      maxCooldownWaitMs: 60_000,
    };

    controller.markRateLimited("model-a", {
      retryAfterMs: 300_000,
      resetAt: "2026-11-30T13:05:00.000Z",
      source: "error-body",
    });
    controller.markRateLimited("model-b", {
      retryAfterMs: 180_000,
      resetAt: "2026-11-30T13:03:00.000Z",
      source: "error-body",
    });

    const decision = controller.decideRoute(policy);
    expect(decision.action).toBe("suspend_until_reset");
    if (decision.action === "suspend_until_reset") {
      expect(decision.model).toBe("model-b");
      expect(decision.waitMs).toBe(180_000);
      expect(decision.resetAt).toBe("2026-11-30T13:03:00.000Z");
      expect(decision.reason).toContain("fallback");
    }
  });

  it("applies scene override before checking cooldowns", () => {
    const controller = new ModelRoutingController({ now: () => BASE_NOW });
    const policy: StageRoutingPolicy = {
      primaryModel: "default-writer",
      sceneOverrides: { climax: "climax-opus" },
      allowFallbackOnRateLimit: false,
      maxCooldownWaitMs: 30_000,
    };

    controller.markRateLimited("default-writer", {
      retryAfterMs: 120_000,
      source: "default",
    });

    // Climax scene uses its own non-cooled-down override model
    expect(controller.decideRoute(policy, "climax")).toEqual({
      action: "use_model",
      model: "climax-opus",
      isFallback: false,
    });

    // If climax-opus is also rate-limited, suspends on climax-opus
    controller.markRateLimited("climax-opus", {
      retryAfterMs: 90_000,
      resetAt: "2026-11-30T13:01:30.000Z",
      source: "error-body",
    });

    const decision = controller.decideRoute(policy, "climax");
    expect(decision.action).toBe("suspend_until_reset");
    if (decision.action === "suspend_until_reset") {
      expect(decision.model).toBe("climax-opus");
    }
  });
});

describe("overrideToRoutingPolicy", () => {
  it("handles undefined, string, and AgentLLMOverride inputs", () => {
    expect(overrideToRoutingPolicy(undefined, "default-model")).toEqual({
      primaryModel: "default-model",
    });

    expect(overrideToRoutingPolicy("custom-model", "default-model")).toEqual({
      primaryModel: "custom-model",
    });

    expect(overrideToRoutingPolicy("   ", "default-model")).toEqual({
      primaryModel: "default-model",
    });

    const override: AgentLLMOverride = {
      model: "claude-opus-4",
      fallbackModels: ["claude-sonnet-4", "gpt-5"],
      allowFallbackOnRateLimit: false,
      maxCooldownWaitMs: 90_000,
      sceneOverrides: { battle: "gpt-5" },
    };

    const policy = overrideToRoutingPolicy(override, "default-model");
    expect(policy).toEqual({
      primaryModel: "claude-opus-4",
      fallbackModels: ["claude-sonnet-4", "gpt-5"],
      allowFallbackOnRateLimit: false,
      maxCooldownWaitMs: 90_000,
      sceneOverrides: { battle: "gpt-5" },
    });
  });
});
