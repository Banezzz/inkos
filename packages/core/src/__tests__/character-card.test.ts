import { describe, expect, it } from "vitest";
import {
  CharacterDifferentiationSchema,
  StructuredRoleCardSchema,
  checkCastSimilarity,
  parseStructuredRoleCard,
  renderRoleDifferentiationPrompt,
} from "../models/character-card.js";
import { ObservationSchema } from "../models/observation.js";

describe("character-card", () => {
  describe("schemas", () => {
    it("enforces strict schemas for differentiation and structured role cards", () => {
      const diff = CharacterDifferentiationSchema.parse({
        personality: "Reserved and analytical",
        catchphrases: ["Interesting."],
      });
      expect(diff.personality).toBe("Reserved and analytical");

      expect(() =>
        CharacterDifferentiationSchema.parse({
          personality: "Calm",
          unexpectedField: true,
        }),
      ).toThrow();

      const card = StructuredRoleCardSchema.parse({
        name: "Lin Ci",
        tier: "major",
        differentiation: diff,
        rawMarkdown: "# Lin Ci",
      });
      expect(card.name).toBe("Lin Ci");

      expect(() =>
        StructuredRoleCardSchema.parse({
          name: "",
          tier: "major",
          rawMarkdown: "",
        }),
      ).toThrow();
    });
  });

  describe("parseStructuredRoleCard", () => {
    it("extracts structured fields from Chinese Markdown headings", () => {
      const content = [
        "# 苏晚",
        "",
        "出身北境医馆的冷面药师，擅长以毒攻毒。",
        "",
        "## 性格",
        "外冷内热，嘴硬心软，面对危机时极度理性。",
        "",
        "## 说话方式",
        "语速偏慢，习惯用反问句试探对方底线。",
        "",
        "## 口癖",
        "常挂在嘴边的词：「别自作聪明」、「你确定？」",
        "",
        "## 亲密风格",
        "嘴上嫌弃却会默默记住对方的伤口与忌口，排斥公开示好。",
        "",
        "## 招牌动作",
        "- 思考时会用银针轻点药匣边缘",
        "- 紧张时下意识压低帽檐，视线移向门口",
        "",
        "## 禁忌词",
        "「求你了」、「我错了」、「随便你吧」",
        "",
        "## 攻略弧线终局",
        "放下家族灭门愧疚，愿意把后背交给同伴共同追查真相。",
      ].join("\n");

      const parsed = parseStructuredRoleCard({
        tier: "major",
        name: "苏晚",
        content,
      });

      expect(parsed.name).toBe("苏晚");
      expect(parsed.tier).toBe("major");
      expect(parsed.summary).toBe("出身北境医馆的冷面药师，擅长以毒攻毒。");
      expect(parsed.rawMarkdown).toBe(content);
      expect(parsed.differentiation).toEqual({
        personality: "外冷内热，嘴硬心软，面对危机时极度理性。",
        voiceStyle: "语速偏慢，习惯用反问句试探对方底线。",
        catchphrases: ["别自作聪明", "你确定？"],
        interactionStyle: "嘴上嫌弃却会默默记住对方的伤口与忌口，排斥公开示好。",
        signatureHabits: [
          "思考时会用银针轻点药匣边缘",
          "紧张时下意识压低帽檐，视线移向门口",
        ],
        tabooPhrases: ["求你了", "我错了", "随便你吧"],
        arcEndpoint: "放下家族灭门愧疚，愿意把后背交给同伴共同追查真相。",
      });
    });

    it("extracts structured fields from English Markdown headings and delimited lists", () => {
      const content = [
        "# Nora Hale",
        "",
        "## Summary",
        "Archivist guarding forged maritime ledgers.",
        "",
        "## Personality",
        "Suspicious, methodical, and relentlessly patient.",
        "",
        "## Voice / Catchphrases",
        "Dry and clipped; repeats \"check the ledger\", \"numbers do not blink\".",
        "",
        "## Interaction Style",
        "Keeps physical distance until trust is earned through verifiable deeds.",
        "",
        "## Signature Habits",
        "Taps brass compass, folds receipts into triangles",
        "",
        "## Taboo",
        "trust me, whatever, calm down",
        "",
        "## Arc",
        "Burns the forged index and testifies openly before the harbor court.",
      ].join("\n");

      const parsed = parseStructuredRoleCard({
        tier: "major",
        name: "Nora Hale",
        content,
      });

      expect(parsed.summary).toBe("Archivist guarding forged maritime ledgers.");
      expect(parsed.differentiation).toEqual({
        personality: "Suspicious, methodical, and relentlessly patient.",
        voiceStyle: "Dry and clipped; repeats \"check the ledger\", \"numbers do not blink\".",
        catchphrases: ["check the ledger", "numbers do not blink"],
        interactionStyle: "Keeps physical distance until trust is earned through verifiable deeds.",
        signatureHabits: ["Taps brass compass", "folds receipts into triangles"],
        tabooPhrases: ["trust me", "whatever", "calm down"],
        arcEndpoint: "Burns the forged index and testifies openly before the harbor court.",
      });
    });

    it("parses JSON and YAML inkos-role-card metadata blocks and merges with Markdown", () => {
      const jsonContent = [
        "<!-- inkos-role-card",
        "```json",
        JSON.stringify({
          summary: "Undercover cartographer",
          personality: "Playful façade hiding calculated paranoia",
          catchphrases: ["Mark the margin", "Count twice"],
          tabooPhrases: ["Never mind"],
        }),
        "```",
        "-->",
        "",
        "## 角色弧线",
        "不再躲在假身份后，主动公开星图原件。",
      ].join("\n");

      const fromJson = parseStructuredRoleCard({
        tier: "major",
        name: "陈砚",
        content: jsonContent,
      });

      expect(fromJson.summary).toBe("Undercover cartographer");
      expect(fromJson.differentiation?.personality).toBe("Playful façade hiding calculated paranoia");
      expect(fromJson.differentiation?.catchphrases).toEqual(["Mark the margin", "Count twice"]);
      expect(fromJson.differentiation?.tabooPhrases).toEqual(["Never mind"]);
      expect(fromJson.differentiation?.arcEndpoint).toBe("不再躲在假身份后，主动公开星图原件。");

      const yamlContent = [
        "<!-- inkos-role-card",
        "personality: Blunt and fearless",
        "voice_style: Short imperative bursts",
        "catchphrases: [\"Move.\", \"No excuses.\"]",
        "signature_habits:",
        "  - Cracks knuckles before negotiating",
        "  - Stands near exits",
        "arc_endpoint: Learns to delegate command without self-sabotage",
        "-->",
        "",
        "Plain notes below.",
      ].join("\n");

      const fromYaml = parseStructuredRoleCard({
        tier: "minor",
        name: "Captain Ren",
        content: yamlContent,
      });

      expect(fromYaml.summary).toBe("Plain notes below.");
      expect(fromYaml.differentiation).toEqual({
        personality: "Blunt and fearless",
        voiceStyle: "Short imperative bursts",
        catchphrases: ["Move.", "No excuses."],
        signatureHabits: [
          "Cracks knuckles before negotiating",
          "Stands near exits",
        ],
        arcEndpoint: "Learns to delegate command without self-sabotage",
      });
    });

    it("degrades gracefully on plain freeform Markdown role cards", () => {
      const freeform = "老张是码头摆渡人，熟悉潮汐变化，但守口如瓶。";
      const parsed = parseStructuredRoleCard({
        tier: "minor",
        name: "老张",
        content: freeform,
      });

      expect(parsed.name).toBe("老张");
      expect(parsed.tier).toBe("minor");
      expect(parsed.summary).toBe(freeform);
      expect(parsed.differentiation).toBeUndefined();
      expect(parsed.rawMarkdown).toBe(freeform);
    });
  });

  describe("renderRoleDifferentiationPrompt", () => {
    it("renders only populated differentiation fields and skips plain cards", () => {
      const rich = parseStructuredRoleCard({
        tier: "major",
        name: "苏晚",
        content: "## 性格\n外冷内热\n\n## 口癖\n「别多嘴」\n\n## 禁忌词\n「求你了」",
      });
      const plain = parseStructuredRoleCard({
        tier: "minor",
        name: "老张",
        content: "普通船夫。",
      });

      const rendered = renderRoleDifferentiationPrompt([rich, plain]);
      expect(rendered).toContain("## Character Differentiation");
      expect(rendered).toContain("### 苏晚 (major)");
      expect(rendered).toContain("- Personality: 外冷内热");
      expect(rendered).toContain("- Catchphrases: 别多嘴");
      expect(rendered).toContain("- Taboo Phrases (DO NOT USE): 求你了");
      expect(rendered).not.toContain("Interaction Style");
      expect(rendered).not.toContain("Arc Endpoint");
      expect(rendered).not.toContain("老张");

      expect(renderRoleDifferentiationPrompt([plain])).toBe("");
      expect(renderRoleDifferentiationPrompt([])).toBe("");
    });
  });

  describe("checkCastSimilarity", () => {
    it("detects CJK trait collisions and emits valid cast-trait-overlap observations", () => {
      const cardA = parseStructuredRoleCard({
        tier: "major",
        name: "冷月",
        content: [
          "## 性格",
          "冷漠疏离，习惯压抑情绪，防备心极强，从不轻易信任他人。",
          "## 说话方式",
          "语调平淡简短，喜欢冷嘲热讽。",
        ].join("\n"),
      });
      const cardB = parseStructuredRoleCard({
        tier: "major",
        name: "霜华",
        content: [
          "## 性格",
          "冷漠疏离，习惯压抑情绪，防备心极强，绝不轻易信任他人。",
          "## 说话方式",
          "温和客气，常引经据典。",
        ].join("\n"),
      });
      const cardC = parseStructuredRoleCard({
        tier: "major",
        name: "阿火",
        content: [
          "## 性格",
          "热烈奔放，直来直去，喜怒全写在脸上，天生乐天派。",
          "## 说话方式",
          "大嗓门，爱讲江湖段子。",
        ].join("\n"),
      });

      const report = checkCastSimilarity([cardA, cardB, cardC]);
      expect(report.checkedCount).toBe(3);

      const personalityCollision = report.collisions.find(
        (collision) => collision.field === "personality",
      );
      expect(personalityCollision).toBeDefined();
      expect(personalityCollision!.pair).toEqual(["冷月", "霜华"]);
      expect(personalityCollision!.similarity).toBeGreaterThanOrEqual(0.45);
      expect(personalityCollision!.sharedTraits.length).toBeGreaterThan(0);

      // Distinct character阿火 should not collide with either cardA or cardB.
      expect(report.collisions.some((c) => c.pair.includes("阿火"))).toBe(false);

      expect(report.observations.length).toBe(report.collisions.length);
      for (const observation of report.observations) {
        expect(ObservationSchema.parse(observation)).toBeTruthy();
        expect(observation.code).toBe("cast-trait-overlap");
        expect(observation.category).toBe("quality");
        expect(observation.assessment).toBe("issue");
      }
    });

    it("detects English token overlap while respecting custom thresholds", () => {
      const a = parseStructuredRoleCard({
        tier: "major",
        name: "Elena",
        content: [
          "## Personality",
          "Stoic guarded strategist hiding guilt beneath ruthless efficiency.",
          "## Interaction Style",
          "Deflects warmth with sarcasm and tactical distance.",
        ].join("\n"),
      });
      const b = parseStructuredRoleCard({
        tier: "major",
        name: "Kira",
        content: [
          "## Personality",
          "Stoic guarded strategist masking guilt beneath ruthless efficiency.",
          "## Interaction Style",
          "Embraces allies freely and speaks with disarming sincerity.",
        ].join("\n"),
      });

      const defaultReport = checkCastSimilarity([a, b]);
      expect(defaultReport.collisions.some((c) => c.field === "personality")).toBe(true);

      const strictReport = checkCastSimilarity([a, b], { jaccardThreshold: 0.99 });
      expect(strictReport.collisions).toHaveLength(0);
      expect(strictReport.observations).toHaveLength(0);
    });

    it("flags overall collision when identical traits are swapped across fields", () => {
      const a = parseStructuredRoleCard({
        tier: "major",
        name: "甲",
        content: "## 性格\n冷漠疏离压抑情绪\n## 互动风格\n嘴硬心软默默守护",
      });
      const b = parseStructuredRoleCard({
        tier: "major",
        name: "乙",
        content: "## 性格\n嘴硬心软默默守护\n## 互动风格\n冷漠疏离压抑情绪",
      });

      const report = checkCastSimilarity([a, b]);
      expect(report.collisions.some((c) => c.field === "overall")).toBe(true);
      expect(report.observations[0]?.code).toBe("cast-trait-overlap");
    });

    it("handles cards without differentiation without false positives", () => {
      const a = parseStructuredRoleCard({ tier: "minor", name: "路人甲", content: "杂货铺掌柜。" });
      const b = parseStructuredRoleCard({ tier: "minor", name: "路人乙", content: "杂货铺掌柜。" });

      const report = checkCastSimilarity([a, b]);
      expect(report.checkedCount).toBe(2);
      expect(report.collisions).toHaveLength(0);
      expect(report.observations).toHaveLength(0);
    });
  });
});
