import { describe, expect, it } from "vitest";
import type { BookRules } from "../models/book-rules.js";
import { ObservationSchema } from "../models/observation.js";
import {
  evaluateHardGuards,
  evaluateLedgerHardGuards,
  extractBalancedBlocks,
  formatHardGuardFeedback,
  hardGuardViolationsToObservations,
  isBalancedDelimiters,
} from "../utils/book-hard-guards.js";

function makeRules(hardGuards: BookRules["hardGuards"]): BookRules {
  return {
    version: "2",
    prohibitions: [],
    enableFullCastTracking: true,
    allowedDeviations: [],
    hardGuards,
  };
}

describe("extractBalancedBlocks", () => {
  it("extracts nested bracket blocks intact as outermost units", () => {
    const text = "前文叙述。【红颜羁绊：林氏旧约【水路】：江南漕运支线】中段正文。【系统提示：内嵌【甲】与【乙】完结】收尾。";
    expect(extractBalancedBlocks(text)).toEqual([
      "【红颜羁绊：林氏旧约【水路】：江南漕运支线】",
      "【系统提示：内嵌【甲】与【乙】完结】",
    ]);
  });

  it("handles deeply nested blocks and skips unmatched delimiters", () => {
    const text = "】孤立右括号【外层【中层【内层】】完】【未闭合内容";
    expect(extractBalancedBlocks(text)).toEqual(["【外层【中层【内层】】完】"]);
  });

  it("supports custom multi-character and identical delimiters", () => {
    expect(extractBalancedBlocks("a <<outer <<inner>> end>> b", "<<", ">>")).toEqual([
      "<<outer <<inner>> end>>",
    ]);
    expect(extractBalancedBlocks("x ||one|| y ||two|| z", "||", "||")).toEqual([
      "||one||",
      "||two||",
    ]);
    expect(extractBalancedBlocks("anything", "", "】")).toEqual([]);
  });
});

describe("isBalancedDelimiters", () => {
  it("reports balanced nested pairs accurately", () => {
    const text = "【红颜羁绊：……【水路】：……】";
    expect(isBalancedDelimiters(text, "【", "】")).toEqual({
      balanced: true,
      unmatchedOpen: 0,
      unmatchedClose: 0,
    });
  });

  it("counts unmatched open and unmatched close delimiters", () => {
    expect(isBalancedDelimiters("【红颜羁绊：【水路】", "【", "】")).toEqual({
      balanced: false,
      unmatchedOpen: 1,
      unmatchedClose: 0,
    });
    expect(isBalancedDelimiters("】前文【正常】】", "【", "】")).toEqual({
      balanced: false,
      unmatchedOpen: 0,
      unmatchedClose: 2,
    });
    expect(isBalancedDelimiters("】错序【", "【", "】")).toEqual({
      balanced: false,
      unmatchedOpen: 1,
      unmatchedClose: 1,
    });
  });

  it("handles identical open/close delimiters", () => {
    expect(isBalancedDelimiters("||a|| ||b||", "||", "||")).toEqual({
      balanced: true,
      unmatchedOpen: 0,
      unmatchedClose: 0,
    });
    expect(isBalancedDelimiters("||a|| ||unclosed", "||", "||")).toEqual({
      balanced: false,
      unmatchedOpen: 1,
      unmatchedClose: 0,
    });
  });
});

describe("evaluateHardGuards", () => {
  it("returns empty violations when rules or hardGuards are absent", () => {
    expect(evaluateHardGuards("正文内容。", undefined)).toEqual([]);
    expect(evaluateHardGuards("正文内容。", makeRules(undefined))).toEqual([]);
  });

  it("supports lookaround regexes such as 上海(?!报) and deduplicates matches", () => {
    const rules = makeRules({
      forbiddenPatterns: [
        { pattern: "上海(?!报)", label: "现代地名-上海" },
      ],
    });

    expect(evaluateHardGuards("他在上海报馆印了一份上海报。", rules)).toEqual([]);

    const violations = evaluateHardGuards(
      "船抵上海码头，他又买了上海报，转身离开上海。",
      rules,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      code: "forbidden-pattern",
      label: "现代地名-上海",
      matches: ["上海"],
    });
  });

  it("supports custom flags without g and handles invalid regexes safely", () => {
    const rules = makeRules({
      forbiddenPatterns: [
        { pattern: "modern", flags: "i", label: "case-insensitive" },
        { pattern: "[unclosed-group", label: "broken-rule" },
      ],
    });

    const violations = evaluateHardGuards("Modern gadgets and MODERN slang.", rules);
    expect(violations).toHaveLength(2);
    expect(violations[0]).toMatchObject({
      code: "forbidden-pattern",
      label: "case-insensitive",
      matches: ["Modern", "MODERN"],
    });
    expect(violations[1]).toMatchObject({
      code: "invalid-pattern",
      label: "broken-rule",
      matches: [],
    });
  });

  it("respects allowIfInBaseline when baselineText is provided", () => {
    const rules = makeRules({
      forbiddenPatterns: [
        { pattern: "手机|电脑", label: "现代器物", allowIfInBaseline: true },
        { pattern: "上海(?!报)", label: "禁词地名", allowIfInBaseline: true },
        { pattern: "系统面板", label: "硬禁词", allowIfInBaseline: false },
      ],
    });

    const baselineText = "旧文背景里只提过手机，以及上海报，以及系统面板。";
    const text = "他收起手机，又拿出电脑，启程去上海，顺手打开系统面板。";

    const violations = evaluateHardGuards(text, rules, { baselineText });
    expect(violations).toHaveLength(3);
    expect(violations[0]).toMatchObject({
      code: "forbidden-pattern",
      label: "现代器物",
      matches: ["电脑"],
    });
    expect(violations[1]).toMatchObject({
      code: "forbidden-pattern",
      label: "禁词地名",
      matches: ["上海"],
    });
    expect(violations[2]).toMatchObject({
      code: "forbidden-pattern",
      label: "硬禁词",
      matches: ["系统面板"],
    });
  });

  it("checks requiredBalancedPairs, forbidMarkdownBullets, and forbidCodeFences", () => {
    const rules = makeRules({
      requiredBalancedPairs: [{ open: "【", close: "】", label: "状态栏括号" }],
      forbidMarkdownBullets: true,
      forbidCodeFences: true,
    });

    const clean = "正文开始。【红颜羁绊：甲【水路】：乙】\n他语气一顿-并未多言。";
    expect(evaluateHardGuards(clean, rules)).toEqual([]);

    const dirty = [
      "【红颜羁绊：【水路】",
      "- 第一条要点",
      "  - 第二条要点",
      "```markdown",
      "正文片段",
      "```",
    ].join("\n");

    const violations = evaluateHardGuards(dirty, rules);
    expect(violations.map((v) => v.code)).toEqual([
      "unbalanced-delimiter",
      "markdown-bullet",
      "code-fence",
    ]);
    expect(violations[1]?.matches).toEqual(["- 第一条要点", "- 第二条要点"]);
    expect(violations[2]?.matches).toEqual(["```markdown", "```"]);
  });
});

describe("evaluateLedgerHardGuards", () => {
  const rules = makeRules({
    forbiddenPatterns: [
      { pattern: "上海(?!报)", label: "禁词地名" },
      { pattern: "手机", label: "现代器物" },
    ],
  });

  it("detects contamination across summary, facts, and hooks with field annotations", () => {
    const violations = evaluateLedgerHardGuards(
      {
        summary: "主角抵达上海并读了上海报。",
        facts: [
          { subject: "林轩", predicate: "持有", object: "一部手机" },
          { subject: "上海总舵", predicate: "发布", object: "上海报" },
        ],
        hooks: [
          {
            hookId: "hook-01",
            notes: "暗线涉及手机信号",
            expectedPayoff: "在京城收网",
          },
          {
            notes: "正常伏笔",
            expectedPayoff: "前往上海码头接头",
          },
        ],
      },
      rules,
    );

    expect(violations.map((v) => v.label)).toEqual([
      "禁词地名 (summary)",
      "禁词地名 (facts[1].subject)",
      "禁词地名 (hooks[1].expectedPayoff)",
      "现代器物 (facts[0].object)",
      "现代器物 (hooks[hook-01].notes)",
    ]);
    expect(violations.every((v) => v.code === "ledger-forbidden-pattern")).toBe(true);
    expect(violations[0]?.message).toContain("summary");
    expect(violations[3]?.message).toContain("facts[0].object");
    expect(violations[4]?.message).toContain("hooks[hook-01].notes");
  });

  it("skips ledger evaluation when enforceInStateLedger is explicitly false", () => {
    const disabledRules = makeRules({
      enforceInStateLedger: false,
      forbiddenPatterns: [{ pattern: "上海(?!报)", label: "禁词地名" }],
    });

    expect(
      evaluateLedgerHardGuards({ summary: "前往上海" }, disabledRules),
    ).toEqual([]);
  });
});

describe("formatHardGuardFeedback and hardGuardViolationsToObservations", () => {
  it("returns empty feedback string when there are no violations", () => {
    expect(formatHardGuardFeedback([])).toBe("");
    expect(hardGuardViolationsToObservations([])).toEqual([]);
  });

  it("formats actionable feedback and converts violations to valid ObservationSchema objects", () => {
    const rules = makeRules({
      forbiddenPatterns: [{ pattern: "上海(?!报)", label: "现代地名" }],
      forbidCodeFences: true,
    });
    const violations = evaluateHardGuards("他去了上海。\n```", rules);

    const feedback = formatHardGuardFeedback(violations);
    expect(feedback).toContain("[forbidden-pattern]");
    expect(feedback).toContain("现代地名");
    expect(feedback).toContain("上海");
    expect(feedback).toContain("[code-fence]");

    const observations = hardGuardViolationsToObservations(violations);
    expect(observations).toHaveLength(2);
    for (const obs of observations) {
      const parsed = ObservationSchema.parse(obs);
      expect(parsed.category).toBe("quality");
      expect(parsed.assessment).toBe("issue");
      expect(parsed.code.startsWith("hard-guard:")).toBe(true);
    }
  });
});
