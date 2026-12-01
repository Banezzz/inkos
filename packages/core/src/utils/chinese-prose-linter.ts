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

/**
 * High-frequency Chinese micro-action and pacing tic families commonly
 * overused across long-form LLM-generated serials.
 */
export const MICRO_ACTION_TIC_FAMILIES: readonly ClichéPatternRule[] = [
  {
    id: "glance_action",
    label: "看/扫/瞥/瞄了一眼",
    regex: /[看扫瞥瞄]了一眼/g,
  },
  {
    id: "beat_seconds",
    label: "停/看/过/沉默/顿/愣/静/等了[一两三半]秒",
    regex: /(?:停|看|过|沉默|顿|愣|静|等)了[一两三半]秒/g,
  },
  {
    id: "chuckle_reaction",
    label: "笑了一声/笑了一下/哼了一声",
    regex: /笑了一声|笑了一下|哼了一声/g,
  },
  {
    id: "pause_beat",
    label: "停了一下/顿了一下/愣了一下",
    regex: /[停顿愣]了一下/g,
  },
  {
    id: "desk_prop_action",
    label: "往桌上一…/把手机(反)扣在桌上/拍在桌上",
    regex: /往桌上一[\u4e00-\u9fff]|把手机(?:反)?扣在桌上|拍在桌上/g,
  },
  {
    id: "tap_action",
    label: "敲了[一两三]下",
    regex: /敲了[一两三]下/g,
  },
  {
    id: "look_up_action",
    label: "抬(起)眼看",
    regex: /抬(?:起)?眼看/g,
  },
  {
    id: "half_inch_distance",
    label: "半寸",
    regex: /半寸/g,
  },
  {
    id: "clavicle_anchor",
    label: "锁骨",
    regex: /锁骨/g,
  },
  {
    id: "silent_beat",
    label: "没说话/一个字没说/一句话没说/没有说话",
    regex: /没说话|一个字没说|一句话没说|没有说话/g,
  },
];

export interface IntraChapterTicHit {
  id: string;
  label: string;
  count: number;
  threshold: number;
}

export interface ProseLintReport {
  charCount: number;
  totalMarkerHits: number;
  densityPer1k: number;
  markerBreakdown: Record<string, number>;
  cooldownHits: Record<string, number>;
  intraChapterTics: IntraChapterTicHit[];
  observations: Observation[];
}

export interface LintChineseProseOptions {
  markers?: readonly ClichéPatternRule[];
  bannedPhrases?: readonly string[];
  maxDensityPer1k?: number;
  maxBannedHits?: number;
  microActionTics?: readonly ClichéPatternRule[];
  intraChapterTicThreshold?: number;
}

export interface CorpusChapterInput {
  readonly chapterNumber: number;
  readonly text: string;
}

export interface ScanCorpusRepetitionsOptions {
  readonly excludedTerms?: readonly string[];
  readonly minClauseChapters?: number;
  readonly minNgramChapters?: number;
  readonly intraChapterTicThreshold?: number;
  readonly maxClauses?: number;
  readonly maxNgrams?: number;
  readonly microActionTics?: readonly ClichéPatternRule[];
}

export interface RepeatedClauseFinding {
  clause: string;
  chapterCount: number;
  totalHits: number;
  chapterRatio: number;
  sampleChapters: number[];
}

export interface RepeatedNgramFinding {
  ngram: string;
  chapterCount: number;
  totalHits: number;
  chapterRatio: number;
  sampleChapters: number[];
}

export interface CorpusTicFamilySummary {
  id: string;
  label: string;
  totalHits: number;
  chaptersHit: number;
  chapterCoverage: number;
  peakChapter: number | null;
  peakCount: number;
  hammeredChapters: number;
}

export interface CorpusHotspotChapter {
  chapterNumber: number;
  hammeredTicCount: number;
  peakTicCount: number;
  totalTicHits: number;
  tics: IntraChapterTicHit[];
}

export interface CorpusRepetitionReport {
  chapterCount: number;
  intraChapterTicThreshold: number;
  minClauseChapters: number;
  minNgramChapters: number;
  excludedTermCount: number;
  ticFamilies: CorpusTicFamilySummary[];
  hotspotChapters: CorpusHotspotChapter[];
  repeatedClauses: RepeatedClauseFinding[];
  repeatedNgrams: RepeatedNgramFinding[];
  observations: readonly Observation[];
}

const DEFAULT_MAX_DENSITY_PER_1K = 1.5;
const DEFAULT_MAX_BANNED_HITS = 2;
const DEFAULT_INTRA_CHAPTER_TIC_THRESHOLD = 6;
const DEFAULT_MAX_CLAUSES = 30;
const DEFAULT_MAX_NGRAMS = 30;
const DEFAULT_SAMPLE_CHAPTERS_LIMIT = 12;
const DEFAULT_WINDOW_CHAPTERS = 20;
const DEFAULT_COOLDOWN_THRESHOLD = 3;

const CLAUSE_SPLIT_RE = /[\s，。！？；：、,.!?;:~～—\-…“”"'‘’「」『』（）()《》<>【】\[\]\/\\|·•]+/;
const EXACT_CHINESE_CLAUSE_RE = /^[\u4e00-\u9fff]{5,14}$/;
const CJK_FOUR_PLUS_RUN_RE = /[\u4e00-\u9fff]{4,}/g;

/**
 * Strip balanced delimiter blocks (default `【...】`) while preserving nested
 * pairs and leaving unbalanced text intact. Replaced spans become newlines so
 * adjacent prose across a removed banner does not merge into synthetic clauses.
 */
export function stripBalancedSystemBlocks(
  text: string,
  open = "【",
  close = "】",
): string {
  if (!open || !close || !text.includes(open)) {
    return text;
  }

  const stack: number[] = [];
  const closedRanges: Array<{ start: number; end: number }> = [];
  let index = 0;

  while (index < text.length) {
    if (text.startsWith(open, index)) {
      stack.push(index);
      index += open.length;
      continue;
    }
    if (text.startsWith(close, index)) {
      if (stack.length > 0) {
        const start = stack.pop()!;
        closedRanges.push({ start, end: index + close.length });
      }
      index += close.length;
      continue;
    }
    index += 1;
  }

  if (closedRanges.length === 0) {
    return text;
  }

  // Sort by start ascending, then longer spans first, and merge nested/adjacent ranges.
  closedRanges.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of closedRanges) {
    const prev = merged[merged.length - 1];
    if (!prev || range.start > prev.end) {
      merged.push({ start: range.start, end: range.end });
    } else if (range.end > prev.end) {
      prev.end = range.end;
    }
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor) {
      parts.push(text.slice(cursor, range.start));
    }
    parts.push("\n");
    cursor = range.end;
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts.join("");
}

function normalizePositiveIntOption(name: string, value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${resolved}`);
  }
  return resolved;
}

function roundRatio(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 1000) / 1000;
}

function containsExcludedTerm(candidate: string, excludedTerms: readonly string[], checkSubstringOfLongTerm: boolean): boolean {
  for (const term of excludedTerms) {
    if (candidate.includes(term)) {
      return true;
    }
    if (checkSubstringOfLongTerm && term.length > candidate.length && term.includes(candidate)) {
      return true;
    }
  }
  return false;
}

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

function scanMicroActionTics(
  strippedContent: string,
  ticFamilies: readonly ClichéPatternRule[],
  threshold: number,
): { counts: Map<string, number>; hammered: IntraChapterTicHit[] } {
  const counts = new Map<string, number>();
  const hammered: IntraChapterTicHit[] = [];

  for (const rule of ticFamilies) {
    const hits = countRegexMatches(strippedContent, rule.regex);
    if (hits > 0) {
      counts.set(rule.id, (counts.get(rule.id) ?? 0) + hits);
    }
  }

  for (const rule of ticFamilies) {
    const count = counts.get(rule.id) ?? 0;
    if (count >= threshold) {
      hammered.push({
        id: rule.id,
        label: rule.label,
        count,
        threshold,
      });
    }
  }

  hammered.sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  return { counts, hammered };
}

/**
 * Pure local prose linter for Chinese fiction drafts.
 * Measures AI-prose cliché marker density, cooldown phrase repetition, and
 * intra-chapter micro-action tic hammering, emitting structured `Observation`
 * records without any external network calls.
 */
export function lintChineseProse(
  content: string,
  options?: LintChineseProseOptions,
): ProseLintReport {
  const markers = options?.markers ?? DEFAULT_CHINESE_AI_MARKERS;
  const maxDensityPer1k = options?.maxDensityPer1k ?? DEFAULT_MAX_DENSITY_PER_1K;
  const maxBannedHits = options?.maxBannedHits ?? DEFAULT_MAX_BANNED_HITS;
  const microActionTics = options?.microActionTics ?? MICRO_ACTION_TIC_FAMILIES;
  const intraChapterTicThreshold = normalizePositiveIntOption(
    "intraChapterTicThreshold",
    options?.intraChapterTicThreshold,
    DEFAULT_INTRA_CHAPTER_TIC_THRESHOLD,
  );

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

  const strippedForTics = stripBalancedSystemBlocks(content);
  const { hammered: intraChapterTics } = scanMicroActionTics(
    strippedForTics,
    microActionTics,
    intraChapterTicThreshold,
  );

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

  if (intraChapterTics.length > 0) {
    const assessment =
      intraChapterTics.length >= 2 || intraChapterTics.some((t) => t.count >= intraChapterTicThreshold * 2)
        ? "issue"
        : "observation";

    observations.push({
      code: "PROSE_INTRA_CHAPTER_TIC_HAMMERING",
      summary:
        `Chapter repeats ${intraChapterTics.length} micro-action tic family(s) at or above threshold (${intraChapterTicThreshold}): ` +
        intraChapterTics.map((t) => `${t.label} (${t.count}x)`).join(", ") +
        ".",
      reviewQuestion:
        "Can repeated micro-action beats be varied with concrete scene business, character-specific gestures, or direct dialogue?",
      evidence: intraChapterTics.map(
        (t) => `${t.label} (${t.id}): ${t.count}x (threshold ${t.threshold})`,
      ),
      category: "quality",
      assessment,
    });
  }

  return {
    charCount,
    totalMarkerHits,
    densityPer1k,
    markerBreakdown,
    cooldownHits,
    intraChapterTics,
    observations,
  };
}

/**
 * Unsupervised corpus-level repetition and micro-action tic scanner across
 * multi-chapter Chinese serials. Strips balanced `【...】` system banners and
 * filters out clauses/4-grams containing excluded proper nouns or role names.
 */
export function scanCorpusRepetitions(
  chapters: readonly CorpusChapterInput[],
  options?: ScanCorpusRepetitionsOptions,
): CorpusRepetitionReport {
  const ordered = [...chapters].sort((a, b) => a.chapterNumber - b.chapterNumber);
  const chapterCount = ordered.length;

  const intraChapterTicThreshold = normalizePositiveIntOption(
    "intraChapterTicThreshold",
    options?.intraChapterTicThreshold,
    DEFAULT_INTRA_CHAPTER_TIC_THRESHOLD,
  );
  const defaultMinClauseChapters = Math.max(2, Math.min(15, Math.ceil(chapterCount * 0.03)));
  const minClauseChapters = normalizePositiveIntOption(
    "minClauseChapters",
    options?.minClauseChapters,
    defaultMinClauseChapters,
  );
  const defaultMinNgramChapters = Math.max(2, Math.min(25, Math.ceil(chapterCount * 0.05)));
  const minNgramChapters = normalizePositiveIntOption(
    "minNgramChapters",
    options?.minNgramChapters,
    defaultMinNgramChapters,
  );
  const maxClauses = normalizePositiveIntOption(
    "maxClauses",
    options?.maxClauses,
    DEFAULT_MAX_CLAUSES,
  );
  const maxNgrams = normalizePositiveIntOption(
    "maxNgrams",
    options?.maxNgrams,
    DEFAULT_MAX_NGRAMS,
  );
  const microActionTics = options?.microActionTics ?? MICRO_ACTION_TIC_FAMILIES;

  const excludedSet = new Set<string>();
  for (const raw of options?.excludedTerms ?? []) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      excludedSet.add(trimmed);
    }
  }
  const excludedTerms = [...excludedSet];

  const clauseStats = new Map<string, { chapterCount: number; totalHits: number; sampleChapters: number[] }>();
  const ngramStats = new Map<string, { chapterCount: number; totalHits: number; sampleChapters: number[] }>();
  const ticAccum = new Map<
    string,
    {
      id: string;
      label: string;
      totalHits: number;
      chaptersHit: number;
      peakChapter: number | null;
      peakCount: number;
      hammeredChapters: number;
    }
  >();

  for (const rule of microActionTics) {
    if (!ticAccum.has(rule.id)) {
      ticAccum.set(rule.id, {
        id: rule.id,
        label: rule.label,
        totalHits: 0,
        chaptersHit: 0,
        peakChapter: null,
        peakCount: 0,
        hammeredChapters: 0,
      });
    }
  }

  const hotspotChapters: CorpusHotspotChapter[] = [];

  for (const chapter of ordered) {
    const cleaned = stripBalancedSystemBlocks(chapter.text);

    // 1. Micro-action tic family counts & per-chapter hammering
    const { counts: ticCounts, hammered } = scanMicroActionTics(
      cleaned,
      microActionTics,
      intraChapterTicThreshold,
    );

    for (const [id, count] of ticCounts.entries()) {
      const stats = ticAccum.get(id);
      if (!stats) continue;
      stats.totalHits += count;
      stats.chaptersHit += 1;
      if (count > stats.peakCount) {
        stats.peakCount = count;
        stats.peakChapter = chapter.chapterNumber;
      }
      if (count >= intraChapterTicThreshold) {
        stats.hammeredChapters += 1;
      }
    }

    if (hammered.length > 0) {
      const peakTicCount = hammered[0]!.count;
      const totalTicHits = hammered.reduce((sum, hit) => sum + hit.count, 0);
      hotspotChapters.push({
        chapterNumber: chapter.chapterNumber,
        hammeredTicCount: hammered.length,
        peakTicCount,
        totalTicHits,
        tics: hammered,
      });
    }

    // 2. Exact Chinese clauses (5–14 CJK chars)
    const chapterClauses = new Map<string, number>();
    for (const rawPart of cleaned.split(CLAUSE_SPLIT_RE)) {
      if (!rawPart || !EXACT_CHINESE_CLAUSE_RE.test(rawPart)) {
        continue;
      }
      if (excludedTerms.length > 0 && containsExcludedTerm(rawPart, excludedTerms, false)) {
        continue;
      }
      chapterClauses.set(rawPart, (chapterClauses.get(rawPart) ?? 0) + 1);
    }

    for (const [clause, hits] of chapterClauses.entries()) {
      const existing = clauseStats.get(clause);
      if (existing) {
        existing.chapterCount += 1;
        existing.totalHits += hits;
        if (existing.sampleChapters.length < DEFAULT_SAMPLE_CHAPTERS_LIMIT) {
          existing.sampleChapters.push(chapter.chapterNumber);
        }
      } else {
        clauseStats.set(clause, {
          chapterCount: 1,
          totalHits: hits,
          sampleChapters: [chapter.chapterNumber],
        });
      }
    }

    // 3. 4-char CJK n-grams
    const chapterNgrams = new Map<string, number>();
    CJK_FOUR_PLUS_RUN_RE.lastIndex = 0;
    let runMatch: RegExpExecArray | null;
    while ((runMatch = CJK_FOUR_PLUS_RUN_RE.exec(cleaned)) !== null) {
      const run = runMatch[0];
      for (let i = 0; i <= run.length - 4; i += 1) {
        const ngram = run.slice(i, i + 4);
        if (excludedTerms.length > 0 && containsExcludedTerm(ngram, excludedTerms, true)) {
          continue;
        }
        chapterNgrams.set(ngram, (chapterNgrams.get(ngram) ?? 0) + 1);
      }
    }

    for (const [ngram, hits] of chapterNgrams.entries()) {
      const existing = ngramStats.get(ngram);
      if (existing) {
        existing.chapterCount += 1;
        existing.totalHits += hits;
        if (existing.sampleChapters.length < DEFAULT_SAMPLE_CHAPTERS_LIMIT) {
          existing.sampleChapters.push(chapter.chapterNumber);
        }
      } else {
        ngramStats.set(ngram, {
          chapterCount: 1,
          totalHits: hits,
          sampleChapters: [chapter.chapterNumber],
        });
      }
    }
  }

  const ticFamilies: CorpusTicFamilySummary[] = [...ticAccum.values()]
    .map((entry) => ({
      id: entry.id,
      label: entry.label,
      totalHits: entry.totalHits,
      chaptersHit: entry.chaptersHit,
      chapterCoverage: roundRatio(entry.chaptersHit, chapterCount),
      peakChapter: entry.peakChapter,
      peakCount: entry.peakCount,
      hammeredChapters: entry.hammeredChapters,
    }))
    .sort((a, b) => b.totalHits - a.totalHits || b.chaptersHit - a.chaptersHit || a.id.localeCompare(b.id));

  hotspotChapters.sort(
    (a, b) =>
      b.hammeredTicCount - a.hammeredTicCount ||
      b.peakTicCount - a.peakTicCount ||
      a.chapterNumber - b.chapterNumber,
  );

  const repeatedClauses: RepeatedClauseFinding[] = [...clauseStats.entries()]
    .filter(([, stats]) => stats.chapterCount >= minClauseChapters)
    .map(([clause, stats]) => ({
      clause,
      chapterCount: stats.chapterCount,
      totalHits: stats.totalHits,
      chapterRatio: roundRatio(stats.chapterCount, chapterCount),
      sampleChapters: stats.sampleChapters,
    }))
    .sort((a, b) => b.chapterCount - a.chapterCount || b.totalHits - a.totalHits || a.clause.localeCompare(b.clause))
    .slice(0, maxClauses);

  const repeatedNgrams: RepeatedNgramFinding[] = [...ngramStats.entries()]
    .filter(([, stats]) => stats.chapterCount >= minNgramChapters)
    .map(([ngram, stats]) => ({
      ngram,
      chapterCount: stats.chapterCount,
      totalHits: stats.totalHits,
      chapterRatio: roundRatio(stats.chapterCount, chapterCount),
      sampleChapters: stats.sampleChapters,
    }))
    .sort((a, b) => b.chapterCount - a.chapterCount || b.totalHits - a.totalHits || a.ngram.localeCompare(b.ngram))
    .slice(0, maxNgrams);

  const observations: Observation[] = [];

  const severeHotspots = hotspotChapters.filter((chapter) => chapter.hammeredTicCount >= 2);
  if (severeHotspots.length > 0) {
    observations.push({
      code: "CORPUS_MULTI_TIC_HOTSPOTS",
      summary:
        `Detected ${severeHotspots.length} multi-tic hotspot chapter(s) with >= 2 micro-action tic families reaching ` +
        `${intraChapterTicThreshold}+ hits in a single chapter.`,
      reviewQuestion:
        "Which hotspot chapters need targeted prose variation to break up clustered micro-action pacing beats?",
      evidence: severeHotspots.slice(0, 10).map(
        (chapter) =>
          `Ch.${chapter.chapterNumber}: ${chapter.tics.map((t) => `${t.label} (${t.count}x)`).join(", ")}`,
      ),
      category: "quality",
      assessment: "issue",
    });
  } else if (hotspotChapters.length > 0) {
    observations.push({
      code: "CORPUS_TIC_HOTSPOTS",
      summary:
        `Detected ${hotspotChapters.length} chapter(s) hammering a micro-action tic family at ` +
        `${intraChapterTicThreshold}+ hits.`,
      reviewQuestion:
        "Can repeated pacing beats in these chapters be replaced with scene-specific physical actions?",
      evidence: hotspotChapters.slice(0, 10).map(
        (chapter) =>
          `Ch.${chapter.chapterNumber}: ${chapter.tics.map((t) => `${t.label} (${t.count}x)`).join(", ")}`,
      ),
      category: "quality",
      assessment: "observation",
    });
  }

  if (repeatedClauses.length > 0) {
    const assessment = repeatedClauses.some((c) => c.chapterCount >= minClauseChapters * 2)
      ? "issue"
      : "observation";
    observations.push({
      code: "CORPUS_REPEATED_CLAUSES",
      summary:
        `Detected ${repeatedClauses.length} exact Chinese clause(s) repeated across >= ${minClauseChapters} chapters ` +
        `(excluding ${excludedTerms.length} proper/role term(s)).`,
      reviewQuestion:
        "Are these recurring exact clauses intentional stylistic refrains, or stock phrasing that should be diversified across chapters?",
      evidence: repeatedClauses.slice(0, 10).map(
        (item) =>
          `「${item.clause}」: ${item.chapterCount}/${chapterCount} chapters (${item.totalHits} hits; e.g. Ch.${item.sampleChapters.slice(0, 5).join(", ")})`,
      ),
      category: "quality",
      assessment,
    });
  }

  return {
    chapterCount,
    intraChapterTicThreshold,
    minClauseChapters,
    minNgramChapters,
    excludedTermCount: excludedTerms.length,
    ticFamilies,
    hotspotChapters,
    repeatedClauses,
    repeatedNgrams,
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
