import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { Observation } from "../models/observation.js";

export interface ClichéPatternRule {
  id: string;
  label: string;
  regex: RegExp;
}

/** ASCII alias for `ClichéPatternRule`. */
export type ClichePatternRule = ClichéPatternRule;

export const DEFAULT_CHINESE_AI_MARKERS: readonly ClichéPatternRule[] = [
  {
    id: "not-but",
    label: "不是……而是",
    regex: /不是[^。！？；\n]{1,30}?而是/g,
  },
  {
    id: "rather-than",
    label: "与其说……不如说",
    regex: /与其说[^。！？；\n]{1,30}?不如说?/g,
  },
  {
    id: "frozen-air",
    label: "空气仿佛凝固",
    regex: /空气(?:仿佛|似乎|像是|宛如|瞬间)?凝固/g,
  },
  {
    id: "mixed-feelings",
    label: "五味杂陈",
    regex: /五味杂陈/g,
  },
  {
    id: "eye-flash",
    label: "眼底闪过一丝",
    regex: /眼(?:底|中|眸)(?:里)?闪过一丝/g,
  },
  {
    id: "lip-smirk",
    label: "嘴角勾起一抹",
    regex: /嘴角(?:微微)?勾起一抹/g,
  },
  {
    id: "meaningful-look",
    label: "意味深长",
    regex: /意味深长/g,
  },
  {
    id: "this-moment",
    label: "这一刻/那一刻",
    regex: /[这那]一刻/g,
  },
  {
    id: "inner-certainty",
    label: "他知道/她明白",
    regex: /[他她](?:知道|明白)/g,
  },
  {
    id: "paused-briefly",
    label: "顿了顿",
    regex: /顿了顿/g,
  },
  {
    id: "stayed-silent",
    label: "没有说话/没说话",
    regex: /没(?:有)?说话/g,
  },
  {
    id: "knuckles",
    label: "指节",
    regex: /指节/g,
  },
  {
    id: "adams-apple",
    label: "喉结",
    regex: /喉结/g,
  },
  {
    id: "deep-breath",
    label: "深吸一口气",
    regex: /深吸(?:了)?一口气/g,
  },
  {
    id: "em-dash-parenthetical",
    label: "破折号插入语 ——...——",
    regex: /——[^——\n]{1,60}——/g,
  },
];

export const DEFAULT_ROLLING_PHRASES: readonly string[] = [
  "喉咙里滚出",
  "整个人绷",
  "咬住下唇",
  "指节泛白",
  "喉结滚动",
  "深吸一口气",
  "空气仿佛凝固",
  "眼底闪过一丝",
  "嘴角微微上扬",
  "嘴角勾起一抹",
  "五味杂陈",
  "意味深长",
  "瞳孔骤缩",
  "呼吸一滞",
  "倒吸一口凉气",
  "脊背发凉",
  "心头一震",
  "下意识地",
  "不由自主",
  "陷入沉默",
];

export interface ProseLintReport {
  charCount: number;
  totalMarkerHits: number;
  densityPer1k: number;
  markerBreakdown: Record<string, number>;
  cooldownHits: Record<string, number>;
  observations: Observation[];
}

export interface LintChineseProseOptions {
  markers?: readonly ClichéPatternRule[];
  bannedPhrases?: readonly string[];
  maxDensityPer1k?: number;
  maxBannedHits?: number;
}

const DEFAULT_MAX_DENSITY_PER_1K = 1.5;
const DEFAULT_MAX_BANNED_HITS = 2;
const DEFAULT_WINDOW_CHAPTERS = 20;
const DEFAULT_COOLDOWN_THRESHOLD = 3;

function countRegexMatches(content: string, regex: RegExp): number {
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const cloned = new RegExp(regex.source, flags);
  let count = 0;
  let match: RegExpExecArray | null;
  while ((match = cloned.exec(content)) !== null) {
    count += 1;
    if (match[0].length === 0) {
      cloned.lastIndex += 1;
    }
  }
  return count;
}

function countLiteralOccurrences(content: string, phrase: string): number {
  if (!phrase) {
    return 0;
  }
  let count = 0;
  let index = 0;
  while (index <= content.length - phrase.length) {
    const found = content.indexOf(phrase, index);
    if (found === -1) {
      break;
    }
    count += 1;
    index = found + phrase.length;
  }
  return count;
}

/**
 * Pure local prose linter for Chinese fiction drafts.
 * Measures AI-prose cliché marker density and cooldown phrase repetition,
 * emitting structured `Observation` records without any external network calls.
 */
export function lintChineseProse(
  content: string,
  options?: LintChineseProseOptions,
): ProseLintReport {
  const markers = options?.markers ?? DEFAULT_CHINESE_AI_MARKERS;
  const maxDensityPer1k = options?.maxDensityPer1k ?? DEFAULT_MAX_DENSITY_PER_1K;
  const maxBannedHits = options?.maxBannedHits ?? DEFAULT_MAX_BANNED_HITS;

  const charCount = content.replace(/\s+/g, "").length;
  const markerBreakdown: Record<string, number> = {};
  const labelById = new Map<string, string>();
  let totalMarkerHits = 0;

  for (const rule of markers) {
    labelById.set(rule.id, rule.label);
    const hits = countRegexMatches(content, rule.regex);
    if (hits > 0) {
      markerBreakdown[rule.id] = (markerBreakdown[rule.id] ?? 0) + hits;
      totalMarkerHits += hits;
    }
  }

  const densityPer1k =
    charCount === 0
      ? 0
      : Math.round((totalMarkerHits / (charCount / 1_000)) * 100) / 100;

  const cooldownHits: Record<string, number> = {};
  let totalBannedHits = 0;
  const seenBanned = new Set<string>();

  for (const rawPhrase of options?.bannedPhrases ?? []) {
    const phrase = rawPhrase.trim();
    if (!phrase || seenBanned.has(phrase)) {
      continue;
    }
    seenBanned.add(phrase);
    const hits = countLiteralOccurrences(content, phrase);
    if (hits > 0) {
      cooldownHits[phrase] = hits;
      totalBannedHits += hits;
    }
  }

  const observations: Observation[] = [];

  if (densityPer1k > maxDensityPer1k) {
    const sortedMarkers = Object.entries(markerBreakdown).sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    );
    const evidence = sortedMarkers.map(
      ([id, count]) => `${labelById.get(id) ?? id} (${id}): ${count}`,
    );
    const assessment = densityPer1k >= maxDensityPer1k * 2 ? "issue" : "observation";

    observations.push({
      code: "PROSE_CLICHE_DENSITY",
      summary:
        `Chinese AI-prose cliché density is ${densityPer1k}/1k chars ` +
        `(${totalMarkerHits} hits in ${charCount} chars), exceeding threshold ${maxDensityPer1k}/1k.`,
      reviewQuestion:
        "Can repeated formulaic markers be replaced with concrete scene action, sensory detail, or character-specific phrasing?",
      evidence,
      category: "quality",
      assessment,
    });
  }

  if (totalBannedHits > maxBannedHits) {
    const sortedCooldown = Object.entries(cooldownHits).sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    );
    const evidence = sortedCooldown.map(([phrase, count]) => `${phrase}: ${count}`);

    observations.push({
      code: "PROSE_COOLDOWN_PHRASE_REPEAT",
      summary:
        `Draft contains ${totalBannedHits} hits of cooling-down phrases ` +
        `(limit ${maxBannedHits}): ${sortedCooldown.map(([p]) => p).join(", ")}.`,
      reviewQuestion:
        "Which cooling-down phrases should be rewritten so recent chapters do not repeat the same stock phrasing?",
      evidence,
      category: "quality",
      assessment: "issue",
    });
  }

  return {
    charCount,
    totalMarkerHits,
    densityPer1k,
    markerBreakdown,
    cooldownHits,
    observations,
  };
}

export const ClicheCooldownEntrySchema = z.object({
  chapterNumber: z.number().int().nonnegative(),
  phrases: z.record(z.string().min(1), z.number().int().nonnegative()),
}).strict();

export const ClicheCooldownStateSchema = z.object({
  windowChapters: z.number().int().min(1),
  threshold: z.number().int().min(1),
  entries: z.array(ClicheCooldownEntrySchema),
}).strict();

export type ClicheCooldownState = z.infer<typeof ClicheCooldownStateSchema>;
export type ClicheCooldownEntry = z.infer<typeof ClicheCooldownEntrySchema>;

export interface CoolingPhraseSummary {
  phrase: string;
  count: number;
  chapters: number[];
}

export interface ClicheCooldownTrackerOptions {
  windowChapters?: number;
  threshold?: number;
  phrases?: readonly string[];
  extraPhrases?: readonly string[];
}

function buildPhraseBank(
  basePhrases: readonly string[] | undefined,
  extraPhrases: readonly string[] | undefined,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const source = basePhrases ?? DEFAULT_ROLLING_PHRASES;

  for (const raw of [...source, ...(extraPhrases ?? [])]) {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

/**
 * Tracks repeated stock phrases across a rolling chapter window so long-form
 * fiction prompts can suppress overused expressions before they accumulate.
 */
export class ClicheCooldownTracker {
  readonly windowChapters: number;
  readonly threshold: number;
  private readonly phraseBank: readonly string[];
  private entries: ClicheCooldownEntry[] = [];

  constructor(options?: ClicheCooldownTrackerOptions) {
    const windowChapters = options?.windowChapters ?? DEFAULT_WINDOW_CHAPTERS;
    const threshold = options?.threshold ?? DEFAULT_COOLDOWN_THRESHOLD;

    if (!Number.isInteger(windowChapters) || windowChapters < 1) {
      throw new RangeError(`windowChapters must be a positive integer, got ${windowChapters}`);
    }
    if (!Number.isInteger(threshold) || threshold < 1) {
      throw new RangeError(`threshold must be a positive integer, got ${threshold}`);
    }

    this.windowChapters = windowChapters;
    this.threshold = threshold;
    this.phraseBank = buildPhraseBank(options?.phrases, options?.extraPhrases);
  }

  private pruneWindow(): void {
    if (this.entries.length === 0) {
      return;
    }
    this.entries.sort((a, b) => a.chapterNumber - b.chapterNumber);
    const maxChapter = this.entries[this.entries.length - 1]!.chapterNumber;
    const minChapter = maxChapter - this.windowChapters + 1;
    this.entries = this.entries.filter((entry) => entry.chapterNumber >= minChapter);
  }

  recordChapter(chapterNumber: number, content: string): Record<string, number> {
    if (!Number.isInteger(chapterNumber) || chapterNumber < 0) {
      throw new RangeError(`chapterNumber must be a non-negative integer, got ${chapterNumber}`);
    }

    const hits: Record<string, number> = {};
    for (const phrase of this.phraseBank) {
      const count = countLiteralOccurrences(content, phrase);
      if (count > 0) {
        hits[phrase] = count;
      }
    }

    // Replace any existing record for this chapter, then prune outside the rolling window.
    this.entries = this.entries.filter((entry) => entry.chapterNumber !== chapterNumber);
    this.entries.push({ chapterNumber, phrases: hits });
    this.pruneWindow();

    return { ...hits };
  }

  getCoolingPhrases(): CoolingPhraseSummary[] {
    const totals = new Map<string, { count: number; chapters: number[] }>();

    for (const entry of this.entries) {
      for (const [phrase, count] of Object.entries(entry.phrases)) {
        if (count <= 0) {
          continue;
        }
        const existing = totals.get(phrase);
        if (existing) {
          existing.count += count;
          existing.chapters.push(entry.chapterNumber);
        } else {
          totals.set(phrase, { count, chapters: [entry.chapterNumber] });
        }
      }
    }

    const cooling: CoolingPhraseSummary[] = [];
    for (const [phrase, stats] of totals.entries()) {
      if (stats.count >= this.threshold) {
        cooling.push({
          phrase,
          count: stats.count,
          chapters: [...stats.chapters],
        });
      }
    }

    cooling.sort((a, b) => b.count - a.count || a.phrase.localeCompare(b.phrase));
    return cooling;
  }

  renderCooldownPromptBlock(): string {
    const cooling = this.getCoolingPhrases();
    if (cooling.length === 0) {
      return "";
    }

    const lines = [
      `## 近期高频套话冷却清单（近 ${this.windowChapters} 章内已达 ${this.threshold} 次阈值，本章禁止复用）`,
      ...cooling.map(
        (item) =>
          `- 「${item.phrase}」（出现 ${item.count} 次，第 ${item.chapters.join("、")} 章）`,
      ),
      "请改用具体的动作、感官或心理细节表达，不要复用上述短语。",
    ];
    return lines.join("\n");
  }

  toJSON(): ClicheCooldownState {
    return {
      windowChapters: this.windowChapters,
      threshold: this.threshold,
      entries: this.entries.map((entry) => ({
        chapterNumber: entry.chapterNumber,
        phrases: { ...entry.phrases },
      })),
    };
  }

  static fromJSON(
    raw: unknown,
    options?: Pick<ClicheCooldownTrackerOptions, "phrases" | "extraPhrases">,
  ): ClicheCooldownTracker {
    const parsed = ClicheCooldownStateSchema.parse(raw);
    const tracker = new ClicheCooldownTracker({
      windowChapters: parsed.windowChapters,
      threshold: parsed.threshold,
      phrases: options?.phrases,
      extraPhrases: options?.extraPhrases,
    });

    // Deduplicate chapter entries if raw JSON contained duplicates (last wins).
    const byChapter = new Map<number, Record<string, number>>();
    for (const entry of parsed.entries) {
      const cleaned: Record<string, number> = {};
      for (const [phrase, count] of Object.entries(entry.phrases)) {
        if (count > 0) {
          cleaned[phrase] = count;
        }
      }
      byChapter.set(entry.chapterNumber, cleaned);
    }

    tracker.entries = [...byChapter.entries()].map(([chapterNumber, phrases]) => ({
      chapterNumber,
      phrases,
    }));
    tracker.pruneWindow();
    return tracker;
  }

  static async loadFromFile(
    filePath: string,
    options?: ClicheCooldownTrackerOptions,
  ): Promise<ClicheCooldownTracker> {
    let rawText: string;
    try {
      rawText = await readFile(filePath, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return new ClicheCooldownTracker(options);
      }
      throw error;
    }

    const parsed: unknown = JSON.parse(rawText);
    return ClicheCooldownTracker.fromJSON(parsed, {
      phrases: options?.phrases,
      extraPhrases: options?.extraPhrases,
    });
  }

  async saveToFile(filePath: string): Promise<void> {
    const dir = dirname(filePath);
    await mkdir(dir, { recursive: true });
    const tempPath = join(dir, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
    const payload = `${JSON.stringify(this.toJSON(), null, 2)}\n`;

    try {
      await writeFile(tempPath, payload, "utf-8");
      await rename(tempPath, filePath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
