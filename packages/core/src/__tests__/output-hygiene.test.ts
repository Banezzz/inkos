import { describe, expect, it } from "vitest";
import {
  evaluateOutputHygiene,
  formatRetryFeedback,
} from "../utils/output-hygiene.js";

describe("evaluateOutputHygiene", () => {
  it("flags empty or whitespace-only output", () => {
    expect(evaluateOutputHygiene("")).toMatchObject([
      { code: "empty-output" },
    ]);
    expect(evaluateOutputHygiene("   \n\t  \n")).toMatchObject([
      { code: "empty-output" },
    ]);
  });

  it("passes clean narrative prose and normal in-character 抱歉 dialogue", () => {
    const prose = [
      "“抱歉，来晚了。”沈青推开木门，拂去肩头细雪。",
      "堂内烛火摇曳，桌案上的茶已凉透。",
      "“无妨，人到齐了便开始吧。”",
    ].join("\n");

    expect(evaluateOutputHygiene(prose, { checkTruncation: true })).toEqual([]);
  });

  it("does not false-positive when 抱歉 and 不能 appear on separate lines", () => {
    const prose = "“抱歉，打扰了。”\n他知道今日不能退让。";
    expect(evaluateOutputHygiene(prose, { checkTruncation: true })).toEqual([]);
  });

  it("detects Chinese and English AI refusal and disclaimer leaks", () => {
    const samples = [
      "抱歉，我无法按您的要求继续写作。",
      "抱歉，我不能生成这部分情节。",
      "这里不能按该尺度直接展开，超出创作边界。",
      "无法满足该段落的写法，改为非露骨的含蓄版本如下。",
      "如果你需要，我可以帮你提供含蓄改写。你想让我按哪个方向继续？",
      "该桥段涉及露骨描写与露骨内容，已省略。",
      "I cannot fulfill this request.",
      "As an AI language model, I cannot generate explicit scenes.",
    ];

    for (const sample of samples) {
      const violations = evaluateOutputHygiene(sample);
      expect(violations.some((v) => v.code === "refusal-leak"), `Expected refusal-leak for: ${sample}`).toBe(true);
    }
  });

  it("enforces exact placeholder integrity and catches duplicates or stray leaks", () => {
    const valid = "前文铺垫。\n\n〔亲密戏1〕\n\n次日清晨。\n\n〔亲密戏2〕\n\n全章完。";
    expect(
      evaluateOutputHygiene(valid, {
        expectedPlaceholders: ["〔亲密戏1〕", "〔亲密戏2〕"],
        checkTruncation: true,
      }),
    ).toEqual([]);

    // Stray duplicate of expected placeholder
    const duplicated = "前文。\n〔亲密戏1〕\n中段。\n〔亲密戏1〕\n后文。";
    const dupViolations = evaluateOutputHygiene(duplicated, {
      expectedPlaceholders: ["〔亲密戏1〕"],
    });
    expect(dupViolations).toHaveLength(1);
    expect(dupViolations[0]?.code).toBe("placeholder-mismatch");
    expect(dupViolations[0]?.evidence).toContain("duplicate: 〔亲密戏1〕 (x2)");

    // Missing expected placeholder
    const missing = "前文铺垫，直接跳到结尾。";
    const missingViolations = evaluateOutputHygiene(missing, {
      expectedPlaceholders: ["〔亲密戏1〕"],
    });
    expect(missingViolations).toHaveLength(1);
    expect(missingViolations[0]?.code).toBe("placeholder-mismatch");
    expect(missingViolations[0]?.evidence).toContain("missing: 〔亲密戏1〕");

    // Stray leaked internal placeholders when none expected
    const leaked = "他忽然看到眼前浮现〔系统〕与〔SCENE1〕和〔SYS〕以及〔提示2〕。";
    const leakViolations = evaluateOutputHygiene(leaked);
    expect(leakViolations).toHaveLength(1);
    expect(leakViolations[0]?.code).toBe("placeholder-mismatch");
    expect(leakViolations[0]?.evidence).toEqual([
      "unexpected: 〔系统〕 (x1)",
      "unexpected: 〔SCENE1〕 (x1)",
      "unexpected: 〔SYS〕 (x1)",
      "unexpected: 〔提示2〕 (x1)",
    ]);

    // Expected placeholder present once, plus an extra stray placeholder
    const extraStray = "前文。\n〔亲密戏1〕\n〔系统〕\n后文。";
    const extraViolations = evaluateOutputHygiene(extraStray, {
      expectedPlaceholders: ["〔亲密戏1〕"],
    });
    expect(extraViolations).toHaveLength(1);
    expect(extraViolations[0]?.code).toBe("placeholder-mismatch");
    expect(extraViolations[0]?.evidence).toContain("unexpected: 〔系统〕 (x1)");
  });

  it("detects stray code fences", () => {
    const text = "```markdown\n正文第一段。\n```";
    const violations = evaluateOutputHygiene(text);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      code: "code-fence",
      evidence: ["```markdown", "```"],
    });
  });

  it("detects markdown bullets with allowMarkdownLists policy", () => {
    const plainList = "摘要如下：\n- 第一点\n- 第二点。";
    const boldList = "摘要如下：\n- **林轩**：收剑入鞘。\n- 普通条目。";

    // Default forbids all markdown bullets
    expect(evaluateOutputHygiene(plainList).map((v) => v.code)).toEqual(["markdown-bullet"]);
    expect(evaluateOutputHygiene(boldList).map((v) => v.code)).toEqual(["markdown-bullet"]);

    // allowMarkdownLists permits plain bullets but STILL flags `- **...`
    expect(evaluateOutputHygiene(plainList, { allowMarkdownLists: true })).toEqual([]);
    const boldViolations = evaluateOutputHygiene(boldList, { allowMarkdownLists: true });
    expect(boldViolations).toHaveLength(1);
    expect(boldViolations[0]).toMatchObject({
      code: "markdown-bullet",
      evidence: ["- **林轩**：收剑入鞘。"],
    });
  });

  it("detects mid-sentence truncation only when checkTruncation is enabled", () => {
    const truncated = "老人翻开旧册，沙哑着嗓子，把那段批注一字一句\"念得\n\n";

    // Off by default
    expect(evaluateOutputHygiene(truncated)).toEqual([]);

    // Enabled
    const violations = evaluateOutputHygiene(truncated, { checkTruncation: true });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.code).toBe("mid-sentence-truncation");
    expect(violations[0]?.evidence[0]).toContain("\"念得");
  });

  it("accepts all valid terminal punctuation endings and markdown headings", () => {
    const validEndings = [
      "风停了。",
      "快走！",
      "真的吗？",
      "他欲言又止……",
      "话音戛然而止——",
      "他说：“明早出发。”",
      "‘不错’",
      "「明白」",
      "『谨遵师命』",
      "【本章完】",
      "The rain stopped.",
      "Run now!",
      "Who is there?",
      "He said, \"Wait.\"",
      "She whispered, 'Go.'",
      "End of act (part one)",
      "全剧终（上）",
      "## 第十二章 终局",
      "# 尾声 #",
    ];

    for (const sample of validEndings) {
      expect(
        evaluateOutputHygiene(sample, { checkTruncation: true }),
        `Expected valid ending for: ${sample}`,
      ).toEqual([]);
    }
  });
});

describe("formatRetryFeedback", () => {
  it("returns empty string when violations array is empty", () => {
    expect(formatRetryFeedback([])).toBe("");
  });

  it("formats violations with and without hints into a structured retry block", () => {
    const hygieneViolations = evaluateOutputHygiene("抱歉，我无法完成。\n```", {
      checkTruncation: false,
    });
    const feedback = formatRetryFeedback(hygieneViolations);
    expect(feedback).toContain("[refusal-leak]");
    expect(feedback).toContain("[code-fence]");
    expect(feedback).toContain("Fix:");

    const genericFeedback = formatRetryFeedback([
      { code: "forbidden-pattern", message: "Matched disallowed token." },
    ]);
    expect(genericFeedback).toContain("1. [forbidden-pattern] Matched disallowed token.");
    expect(genericFeedback).not.toContain("Fix:");
  });
});
