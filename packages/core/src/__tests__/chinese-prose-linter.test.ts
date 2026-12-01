import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ObservationSchema } from "../models/observation.js";
import {
  ClicheCooldownStateSchema,
  ClicheCooldownTracker,
  DEFAULT_CHINESE_AI_MARKERS,
  DEFAULT_ROLLING_PHRASES,
  MICRO_ACTION_TIC_FAMILIES,
  lintChineseProse,
  scanCorpusRepetitions,
  stripBalancedSystemBlocks,
  type ClichéPatternRule,
} from "../utils/chinese-prose-linter.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "inkos-prose-linter-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("lintChineseProse", () => {
  it("detects all default Chinese AI-prose cliché markers", () => {
    const sample = [
      "这不是愤怒，而是失望。",
      "与其说他在解释，不如说他在试探。",
      "房间里的空气仿佛凝固。",
      "他心中五味杂陈，眼底闪过一丝寒意，嘴角勾起一抹冷笑，语气意味深长。",
      "这一刻，他知道退路已断；那一刻，她明白真相将至。",
      "他顿了顿，没有说话，转身时也没说话。",
      "指节攥得发白，喉结动了一下，深吸一口气。",
      "窗外的雨——像断了线的珠子——砸在青石板上。",
    ].join("\n");

    const report = lintChineseProse(sample);

    expect(report.markerBreakdown["not-but"]).toBe(1);
    expect(report.markerBreakdown["rather-than"]).toBe(1);
    expect(report.markerBreakdown["frozen-air"]).toBe(1);
    expect(report.markerBreakdown["mixed-feelings"]).toBe(1);
    expect(report.markerBreakdown["eye-flash"]).toBe(1);
    expect(report.markerBreakdown["lip-smirk"]).toBe(1);
    expect(report.markerBreakdown["meaningful-look"]).toBe(1);
    expect(report.markerBreakdown["this-moment"]).toBe(2);
    expect(report.markerBreakdown["inner-certainty"]).toBe(2);
    expect(report.markerBreakdown["paused-briefly"]).toBe(1);
    expect(report.markerBreakdown["stayed-silent"]).toBe(2);
    expect(report.markerBreakdown["knuckles"]).toBe(1);
    expect(report.markerBreakdown["adams-apple"]).toBe(1);
    expect(report.markerBreakdown["deep-breath"]).toBe(1);
    expect(report.markerBreakdown["em-dash-parenthetical"]).toBe(1);
    expect(report.totalMarkerHits).toBe(18);
    expect(report.charCount).toBe(sample.replace(/\s+/g, "").length);
    expect(report.densityPer1k).toBeGreaterThan(100);
    expect(report.observations.length).toBe(1);
    expect(() => ObservationSchema.parse(report.observations[0])).not.toThrow();
    expect(report.observations[0]?.category).toBe("quality");
    expect(report.observations[0]?.assessment).toBe("issue");
  });

  it("returns zero observations for clean prose and handles empty content safely", () => {
    const cleanText =
      "清晨的雾气贴着河面缓缓漂浮，码头上搬运盐袋的脚夫踩着湿滑的木板来回穿梭。" +
      "老周把账本夹在腋下，数清最后一筐干鱼，将铜钱串起系在腰间。" +
      "集市东头的豆浆铺掀开蒸笼，白气混着炭火味散进巷口，卖菜的妇人扯着嗓子报出早市价钱。";

    const report = lintChineseProse(cleanText);
    expect(report.totalMarkerHits).toBe(0);
    expect(report.densityPer1k).toBe(0);
    expect(report.markerBreakdown).toEqual({});
    expect(report.cooldownHits).toEqual({});
    expect(report.observations).toEqual([]);

    const emptyReport = lintChineseProse("   \n\t  ");
    expect(emptyReport.charCount).toBe(0);
    expect(emptyReport.totalMarkerHits).toBe(0);
    expect(emptyReport.densityPer1k).toBe(0);
    expect(emptyReport.observations).toEqual([]);
  });

  it("emits observation vs issue based on density threshold and banned phrase hits", () => {
    // 1000 non-whitespace chars with 2 hits -> densityPer1k = 2.0 (> 1.5, < 3.0 -> "observation")
    const filler = "山".repeat(994);
    const moderateText = `${filler}顿了顿顿了顿`;
    const moderateReport = lintChineseProse(moderateText);
    expect(moderateReport.charCount).toBe(1000);
    expect(moderateReport.totalMarkerHits).toBe(2);
    expect(moderateReport.densityPer1k).toBe(2);
    expect(moderateReport.observations).toHaveLength(1);
    expect(moderateReport.observations[0]?.assessment).toBe("observation");
    expect(() => ObservationSchema.parse(moderateReport.observations[0])).not.toThrow();

    // Banned phrase threshold (default maxBannedHits = 2): 2 hits OK, 3 hits emits observation
    const twoBanned = lintChineseProse("甲乙丙丁喉结滚动戊己庚辛喉结滚动", {
      markers: [],
      bannedPhrases: ["喉结滚动"],
    });
    expect(twoBanned.cooldownHits).toEqual({ 喉结滚动: 2 });
    expect(twoBanned.observations).toHaveLength(0);

    const threeBanned = lintChineseProse("喉结滚动甲喉结滚动乙咬住下唇", {
      markers: [],
      bannedPhrases: ["喉结滚动", "咬住下唇"],
    });
    expect(threeBanned.cooldownHits).toEqual({ 喉结滚动: 2, 咬住下唇: 1 });
    expect(threeBanned.observations).toHaveLength(1);
    expect(threeBanned.observations[0]?.code).toBe("PROSE_COOLDOWN_PHRASE_REPEAT");
    expect(threeBanned.observations[0]?.category).toBe("quality");
    expect(threeBanned.observations[0]?.assessment).toBe("issue");
    expect(() => ObservationSchema.parse(threeBanned.observations[0])).not.toThrow();
  });

  it("handles non-global custom marker regexes and preserves idempotency across calls", () => {
    const customMarkers: ClichéPatternRule[] = [
      { id: "custom-sigh", label: "轻叹一声", regex: /轻叹一声/ },
    ];
    const text = "他轻叹一声，又轻叹一声。";

    const first = lintChineseProse(text, { markers: customMarkers, maxDensityPer1k: 500 });
    const second = lintChineseProse(text, { markers: customMarkers, maxDensityPer1k: 500 });

    expect(first.markerBreakdown).toEqual({ "custom-sigh": 2 });
    expect(second.markerBreakdown).toEqual({ "custom-sigh": 2 });
    expect(DEFAULT_CHINESE_AI_MARKERS.length).toBeGreaterThanOrEqual(12);
  });
});

describe("ClicheCooldownTracker", () => {
  it("tracks rolling phrase hits, sorts cooling phrases descending, and renders prompt block", () => {
    const tracker = new ClicheCooldownTracker({
      windowChapters: 5,
      threshold: 3,
      extraPhrases: ["眼尾泛红"],
    });

    expect(DEFAULT_ROLLING_PHRASES).toContain("喉咙里滚出");
    expect(DEFAULT_ROLLING_PHRASES).toContain("整个人绷");
    expect(DEFAULT_ROLLING_PHRASES).toContain("咬住下唇");
    expect(tracker.getCoolingPhrases()).toEqual([]);
    expect(tracker.renderCooldownPromptBlock()).toBe("");

    expect(tracker.recordChapter(1, "他喉结滚动，喉咙里滚出一声低哑的笑。")).toEqual({
      喉结滚动: 1,
      喉咙里滚出: 1,
    });
    tracker.recordChapter(2, "她咬住下唇，整个人绷得笔直，眼尾泛红。");
    tracker.recordChapter(3, "他喉结滚动两次，喉结滚动间又深吸一口气，眼尾泛红。");
    tracker.recordChapter(4, "她眼尾泛红，喉咙里滚出轻哼，又喉咙里滚出一句低语。");
    tracker.recordChapter(5, "他喉结滚动，指节泛白。");

    const cooling = tracker.getCoolingPhrases();
    expect(cooling).toEqual([
      { phrase: "喉结滚动", count: 4, chapters: [1, 3, 5] },
      { phrase: "喉咙里滚出", count: 3, chapters: [1, 4] },
      { phrase: "眼尾泛红", count: 3, chapters: [2, 3, 4] },
    ]);

    const block = tracker.renderCooldownPromptBlock();
    expect(block).toContain("喉结滚动");
    expect(block).toContain("喉咙里滚出");
    expect(block).toContain("眼尾泛红");
    expect(block).toContain("出现 4 次");
  });

  it("replaces existing chapter entries on revision and prunes entries outside the rolling window", () => {
    const tracker = new ClicheCooldownTracker({
      windowChapters: 3,
      threshold: 2,
    });

    tracker.recordChapter(1, "深吸一口气，指节泛白。");
    tracker.recordChapter(2, "深吸一口气，空气仿佛凝固。");
    expect(tracker.getCoolingPhrases()).toEqual([
      { phrase: "深吸一口气", count: 2, chapters: [1, 2] },
    ]);

    // Revise chapter 2 to remove the cliché
    tracker.recordChapter(2, "她推开木窗，冷风灌进屋里。");
    expect(tracker.getCoolingPhrases()).toEqual([]);

    // Record chapters 3 and 4 -> window of 3 is [2, 3, 4], so chapter 1 is pruned
    tracker.recordChapter(3, "深吸一口气。");
    tracker.recordChapter(4, "院中积雪未化，石阶湿冷。");

    const state = tracker.toJSON();
    expect(state.entries.map((e) => e.chapterNumber)).toEqual([2, 3, 4]);
    expect(tracker.getCoolingPhrases()).toEqual([]);
  });

  it("serializes via toJSON/fromJSON and validates strictly with ClicheCooldownStateSchema", () => {
    const tracker = new ClicheCooldownTracker({ windowChapters: 20, threshold: 3 });
    tracker.recordChapter(1, "他嘴角微微上扬，眼底闪过一丝笑意。");
    tracker.recordChapter(2, "她嘴角微微上扬。");
    tracker.recordChapter(3, "他再次嘴角微微上扬。");

    const raw = tracker.toJSON();
    expect(() => ClicheCooldownStateSchema.parse(raw)).not.toThrow();

    const restored = ClicheCooldownTracker.fromJSON(raw);
    expect(restored.getCoolingPhrases()).toEqual([
      { phrase: "嘴角微微上扬", count: 3, chapters: [1, 2, 3] },
    ]);

    // Strict schema rejects unknown properties
    expect(() =>
      ClicheCooldownStateSchema.parse({
        ...raw,
        unexpectedField: true,
      }),
    ).toThrow();
  });

  it("persists atomically via saveToFile and reloads via loadFromFile (including ENOENT fallback)", async () => {
    const dir = await createTempDir();
    const statePath = join(dir, "nested", "cliche-cooldown.json");

    // Non-existent file yields an empty tracker with requested options
    const initial = await ClicheCooldownTracker.loadFromFile(statePath, {
      windowChapters: 10,
      threshold: 2,
    });
    expect(initial.windowChapters).toBe(10);
    expect(initial.threshold).toBe(2);
    expect(initial.getCoolingPhrases()).toEqual([]);

    initial.recordChapter(1, "喉结滚动。");
    initial.recordChapter(2, "喉结滚动，咬住下唇。");
    await initial.saveToFile(statePath);

    // Ensure no leftover temporary files remain after atomic rename
    const siblingFiles = await readdir(join(dir, "nested"));
    expect(siblingFiles).toEqual(["cliche-cooldown.json"]);

    const reloaded = await ClicheCooldownTracker.loadFromFile(statePath);
    expect(reloaded.windowChapters).toBe(10);
    expect(reloaded.threshold).toBe(2);
    expect(reloaded.getCoolingPhrases()).toEqual([
      { phrase: "喉结滚动", count: 2, chapters: [1, 2] },
    ]);
  });
});

describe("micro-action tic hammering and balanced system block stripping", () => {
  it("strips balanced and nested 【...】 blocks while preserving unbalanced prose", () => {
    const raw =
      "她看了一眼窗外。\n" +
      "【系统提示：看了一眼【子任务：扫了一眼】结算完成】\n" +
      "屋里灯光明亮。";
    const stripped = stripBalancedSystemBlocks(raw);
    expect(stripped).toContain("她看了一眼窗外。");
    expect(stripped).toContain("屋里灯光明亮。");
    expect(stripped).not.toContain("系统提示");
    expect(stripped).not.toContain("扫了一眼");

    const unbalanced = "【未闭合提示，她看了一眼手表，推门出去。";
    expect(stripBalancedSystemBlocks(unbalanced)).toBe(unbalanced);
  });

  it("matches all 10 micro-action tic families and flags intra-chapter hammering without system-block pollution", () => {
    expect(MICRO_ACTION_TIC_FAMILIES.map((f) => f.id)).toEqual([
      "glance_action",
      "beat_seconds",
      "chuckle_reaction",
      "pause_beat",
      "desk_prop_action",
      "tap_action",
      "look_up_action",
      "half_inch_distance",
      "clavicle_anchor",
      "silent_beat",
    ]);

    // 5 prose hits + 4 system-banner hits -> below default threshold 6 once 【...】 is stripped
    const withSystemBanners = [
      "他看了一眼账本，扫了一眼门外，瞥了一眼表盘，瞄了一眼屏幕，又看了一眼窗台。",
      "【任务面板：看了一眼、扫了一眼、瞥了一眼、瞄了一眼】",
      "【嵌套播报：【看了一眼】触发奖励】",
    ].join("\n");
    const belowThreshold = lintChineseProse(withSystemBanners, { markers: [] });
    expect(belowThreshold.intraChapterTics).toEqual([]);
    expect(belowThreshold.observations).toEqual([]);

    // 6 prose hits of glance_action -> triggers observation at default threshold 6
    const hammeredSingle =
      "他看了一眼名单，扫了一眼门口，瞥了一眼茶杯，瞄了一眼楼下，看了一眼手表，又扫了一眼窗外。";
    const singleReport = lintChineseProse(hammeredSingle, { markers: [] });
    expect(singleReport.intraChapterTics).toEqual([
      {
        id: "glance_action",
        label: "看/扫/瞥/瞄了一眼",
        count: 6,
        threshold: 6,
      },
    ]);
    expect(singleReport.observations).toHaveLength(1);
    expect(singleReport.observations[0]?.code).toBe("PROSE_INTRA_CHAPTER_TIC_HAMMERING");
    expect(singleReport.observations[0]?.assessment).toBe("observation");
    expect(() => ObservationSchema.parse(singleReport.observations[0])).not.toThrow();

    // All remaining tic families verified with configurable threshold
    const multiTicSample = [
      "他停了半秒，看了两秒，沉默了三秒。",
      "她笑了一声，又笑了一下，冷哼了一声。",
      "他停了一下，顿了一下，愣了一下。",
      "他把茶杯往桌上一放，把手机反扣在桌上，又将文件拍在桌上。",
      "手指敲了一下，又敲了两下，再敲了三下。",
      "他抬眼看她，又抬起眼看窗外，再度抬眼看表。",
      "距离拉近半寸，又退半寸，袖口差半寸。",
      "灯光照在锁骨，指尖掠过锁骨，衣领垂到锁骨。",
      "他没说话，一个字没说，一句话没说，始终没有说话。",
    ].join("\n");
    const multiReport = lintChineseProse(multiTicSample, {
      markers: [],
      intraChapterTicThreshold: 3,
    });
    const hitIds = multiReport.intraChapterTics.map((t) => t.id);
    expect(hitIds).toEqual(
      expect.arrayContaining([
        "beat_seconds",
        "chuckle_reaction",
        "pause_beat",
        "desk_prop_action",
        "tap_action",
        "look_up_action",
        "half_inch_distance",
        "clavicle_anchor",
        "silent_beat",
      ]),
    );
    expect(multiReport.observations).toHaveLength(1);
    expect(multiReport.observations[0]?.assessment).toBe("issue");
    expect(() => ObservationSchema.parse(multiReport.observations[0])).not.toThrow();
  });
});

describe("scanCorpusRepetitions", () => {
  it("mines repeated clauses and 4-grams, filters excluded terms & system blocks, and ranks hotspot chapters", () => {
    const chapters = [
      {
        chapterNumber: 1,
        text: [
          "【系统提示：窗外风声渐起，进度更新】",
          "林知微走进会议室，指尖沿着杯壁缓缓滑动。",
          "会议室里安静得落针可闻。",
          "他看了一眼报表，又扫了一眼白板。",
          "她把手机反扣在桌上，停了一秒，没说话。",
        ].join("\n"),
      },
      {
        chapterNumber: 2,
        text: [
          "林知微走进会议室，翻开季度财务报表。",
          "会议室里安静得落针可闻。",
          "他停了一秒，看了两秒，沉默了三秒，等了半秒。",
          "她看了一眼日程，扫了一眼邮件，瞥了一眼门缝，瞄了一眼走廊。",
          "东海研究院的报价单压在最下面。",
        ].join("\n"),
      },
      {
        chapterNumber: 3,
        text: [
          "林知微走进会议室，合上笔记本电脑。",
          "会议室里安静得落针可闻。",
          "东海研究院的技术顾问提出新方案。",
          "他看了一眼手表，扫了一眼大堂，瞥了一眼电梯，瞄了一眼手机，又看了一眼大门。",
        ].join("\n"),
      },
      {
        chapterNumber: 4,
        text: [
          "【系统提示：窗外风声渐起，进入结算】",
          "东海研究院的新方案终于敲定。",
          "会议室里安静得落针可闻。",
          "他敲了一下桌面，敲了两下键盘，敲了三下扶手，又敲了一下杯沿。",
        ].join("\n"),
      },
    ];

    const report = scanCorpusRepetitions(chapters, {
      excludedTerms: ["林知微", "东海研究院"],
      intraChapterTicThreshold: 4,
      minClauseChapters: 2,
      minNgramChapters: 2,
    });

    expect(report.chapterCount).toBe(4);
    expect(report.excludedTermCount).toBe(2);

    // Repeated exact non-proper clause is surfaced; excluded role-name clause & system banner clause are absent
    const clauses = report.repeatedClauses.map((c) => c.clause);
    expect(clauses).toContain("会议室里安静得落针可闻");
    expect(clauses).not.toContain("林知微走进会议室");
    expect(clauses).not.toContain("窗外风声渐起");

    const topClause = report.repeatedClauses.find((c) => c.clause === "会议室里安静得落针可闻");
    expect(topClause).toEqual({
      clause: "会议室里安静得落针可闻",
      chapterCount: 4,
      totalHits: 4,
      chapterRatio: 1,
      sampleChapters: [1, 2, 3, 4],
    });

    // Repeated 4-grams surface prose repetitions while excluding role names and >4-char proper nouns
    const ngrams = report.repeatedNgrams.map((n) => n.ngram);
    expect(ngrams).toContain("落针可闻");
    expect(ngrams.some((n) => n.includes("林知微"))).toBe(false);
    expect(ngrams).not.toContain("东海研究");
    expect(ngrams).not.toContain("海研究院");

    // Hotspot chapters ranked by hammeredTicCount desc, then peakTicCount desc:
    // Ch.2 has 2 hammered tics (beat_seconds:4, glance_action:4) -> #1
    // Ch.3 has 1 hammered tic (glance_action:5) -> #2
    // Ch.4 has 1 hammered tic (tap_action:4) -> #3
    expect(report.hotspotChapters.map((h) => h.chapterNumber)).toEqual([2, 3, 4]);
    expect(report.hotspotChapters[0]?.hammeredTicCount).toBe(2);
    expect(report.hotspotChapters[1]?.peakTicCount).toBe(5);
    expect(report.hotspotChapters[2]?.peakTicCount).toBe(4);

    // Aggregated tic family totals & peak tracking
    const glance = report.ticFamilies.find((f) => f.id === "glance_action");
    expect(glance).toEqual({
      id: "glance_action",
      label: "看/扫/瞥/瞄了一眼",
      totalHits: 11,
      chaptersHit: 3,
      chapterCoverage: 0.75,
      peakChapter: 3,
      peakCount: 5,
      hammeredChapters: 2,
    });

    // Qualitative observations emitted for multi-tic hotspots and repeated clauses
    const obsCodes = report.observations.map((o) => o.code);
    expect(obsCodes).toContain("CORPUS_MULTI_TIC_HOTSPOTS");
    expect(obsCodes).toContain("CORPUS_REPEATED_CLAUSES");
    for (const obs of report.observations) {
      expect(() => ObservationSchema.parse(obs)).not.toThrow();
    }
  });

  it("scales default minClauseChapters with corpus size and handles empty input safely", () => {
    const empty = scanCorpusRepetitions([]);
    expect(empty.chapterCount).toBe(0);
    expect(empty.minClauseChapters).toBe(2);
    expect(empty.hotspotChapters).toEqual([]);
    expect(empty.repeatedClauses).toEqual([]);
    expect(empty.repeatedNgrams).toEqual([]);
    expect(empty.observations).toEqual([]);

    const hundredChapters = Array.from({ length: 100 }, (_, i) => ({
      chapterNumber: i + 1,
      text: `第${i + 1}章正文内容各自不同。`,
    }));
    const scaled = scanCorpusRepetitions(hundredChapters);
    expect(scaled.minClauseChapters).toBe(3); // ceil(100 * 0.03) = 3
    expect(scaled.minNgramChapters).toBe(5); // ceil(100 * 0.05) = 5
  });
});
