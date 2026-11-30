import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ObservationSchema, type Observation } from "../models/observation.js";
import type { CurrentStateFact } from "../models/runtime-state.js";
import { commitAtomicFileSet } from "../utils/atomic-file-set.js";
import type { RuntimeStateSnapshot } from "./state-reducer.js";

export interface VolumeBoundary {
  readonly volumeNumber: number;
  readonly title: string;
  readonly firstChapter: number;
  readonly lastChapter: number;
}

export interface VolumeBoundaryDetection {
  readonly isVolumeStart: boolean;
  readonly isVolumeEnd: boolean;
  readonly volume?: VolumeBoundary;
  readonly nextVolume?: VolumeBoundary;
}

export interface CalibrationDiscrepancy {
  readonly key: string;
  readonly expectedFromState: string;
  readonly foundInOutline: string;
  readonly detail: string;
}

export interface VolumeCalibrationReport {
  readonly volume: VolumeBoundary;
  readonly nextVolume?: VolumeBoundary;
  readonly summaryMarkdown: string;
  readonly activeFactCount: number;
  readonly openHookCount: number;
  readonly resolvedHookCount: number;
  readonly discrepancies: readonly CalibrationDiscrepancy[];
  readonly observations: readonly Observation[];
}

const VOLUME_HEADING_ZH_RE = /^##\s+第([0-9一二三四五六七八九十百]+)卷(?:\s*[·•:：\-—]\s*(.*)|\s+(.*))?$/;
const VOLUME_HEADING_EN_RE = /^##\s+Volume\s+(\d+)(?:\s*[·•:：\-—]\s*(.*)|\s+(.*))?$/i;

const CHAPTER_RANGE_ZH_RE = /第(\d+)(?:\s*[–—\-~～至到]\s*(\d+))?章/;
const CHAPTER_RANGE_EN_RE = /\bChapters?\s+(\d+)(?:\s*[–—\-~～to]+\s*(\d+))?/i;

const RECAP_SECTION_HEADING_RE = /^#{1,3}\s+.*(?:前情|回顾|总结|上卷|承接|卷初|初始状态|状态快照|recap|summary|carryover|previous\s+volume|starting\s+state)/i;
const CHAPTER_HEADING_LINE_RE = /^#{2,3}\s+(?:第\d+章|Chapters?\s+\d+)/i;

export function parseVolumeBoundaries(volumeMapMarkdown: string): VolumeBoundary[] {
  if (!volumeMapMarkdown.trim()) return [];

  const lines = volumeMapMarkdown.split(/\r?\n/);
  const rawVolumes: Array<{
    volumeNumber: number;
    title: string;
    headingFallbackRange?: [number, number];
    ranges: Array<[number, number]>;
  }> = [];

  let current: (typeof rawVolumes)[number] | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const volumeHeader = parseVolumeHeadingLine(trimmed);
    if (volumeHeader) {
      const headingFallbackRange = parseChapterRange(trimmed) ?? undefined;
      current = {
        volumeNumber: volumeHeader.volumeNumber,
        title: volumeHeader.title,
        headingFallbackRange,
        ranges: [],
      };
      rawVolumes.push(current);
      continue;
    }

    if (!current) continue;

    if (/^###\s+/.test(trimmed)) {
      const range = parseChapterRange(trimmed);
      if (range) {
        current.ranges.push(range);
      }
    }
  }

  const boundaries: VolumeBoundary[] = [];
  for (const entry of rawVolumes) {
    const effectiveRanges = entry.ranges.length > 0
      ? entry.ranges
      : entry.headingFallbackRange
        ? [entry.headingFallbackRange]
        : [];

    if (effectiveRanges.length === 0) continue;

    let firstChapter = Number.POSITIVE_INFINITY;
    let lastChapter = Number.NEGATIVE_INFINITY;
    for (const [start, end] of effectiveRanges) {
      if (start < firstChapter) firstChapter = start;
      if (end > lastChapter) lastChapter = end;
    }

    if (!Number.isFinite(firstChapter) || !Number.isFinite(lastChapter) || lastChapter < firstChapter) {
      continue;
    }

    boundaries.push({
      volumeNumber: entry.volumeNumber,
      title: entry.title || `第${entry.volumeNumber}卷`,
      firstChapter,
      lastChapter,
    });
  }

  return boundaries.sort((left, right) => left.volumeNumber - right.volumeNumber);
}

export function detectVolumeBoundary(
  chapterNumber: number,
  boundaries: readonly VolumeBoundary[],
): VolumeBoundaryDetection {
  const sorted = [...boundaries].sort((left, right) => left.volumeNumber - right.volumeNumber);
  const index = sorted.findIndex(
    (boundary) => chapterNumber >= boundary.firstChapter && chapterNumber <= boundary.lastChapter,
  );

  if (index === -1) {
    return { isVolumeStart: false, isVolumeEnd: false };
  }

  const volume = sorted[index]!;
  const nextVolume = sorted[index + 1];

  return {
    isVolumeStart: chapterNumber === volume.firstChapter,
    isVolumeEnd: chapterNumber === volume.lastChapter,
    volume,
    ...(nextVolume ? { nextVolume } : {}),
  };
}

export function buildVolumeRecapFromSnapshot(
  snapshot: RuntimeStateSnapshot,
  volume: VolumeBoundary,
  options?: {
    readonly nextVolume?: VolumeBoundary;
    readonly nextVolumeOutlineText?: string;
  },
): VolumeCalibrationReport {
  const volumeChapters = [...snapshot.chapterSummaries.rows]
    .filter((row) => row.chapter >= volume.firstChapter && row.chapter <= volume.lastChapter)
    .sort((left, right) => left.chapter - right.chapter);

  const activeFacts = snapshot.currentState.facts
    .filter((fact) => (
      fact.validFromChapter <= volume.lastChapter
      && (fact.validUntilChapter === null || fact.validUntilChapter >= volume.lastChapter)
    ))
    .sort((left, right) => (
      left.subject.localeCompare(right.subject)
      || left.predicate.localeCompare(right.predicate)
      || left.object.localeCompare(right.object)
    ));

  const openHooks = snapshot.hooks.hooks
    .filter((hook) => (
      hook.status !== "resolved"
      && hook.status !== "superseded"
      && hook.startChapter <= volume.lastChapter
    ))
    .sort((left, right) => left.startChapter - right.startChapter || left.hookId.localeCompare(right.hookId));

  const resolvedHooks = snapshot.hooks.hooks
    .filter((hook) => (
      hook.status === "resolved"
      && hook.lastAdvancedChapter >= volume.firstChapter
      && hook.lastAdvancedChapter <= volume.lastChapter
    ))
    .sort((left, right) => left.lastAdvancedChapter - right.lastAdvancedChapter || left.hookId.localeCompare(right.hookId));

  const summaryMarkdown = renderVolumeSummarySection({
    volume,
    chapters: volumeChapters,
    activeFacts,
    openHooks,
    resolvedHooks,
  });

  const discrepancies = options?.nextVolumeOutlineText
    ? detectOutlineDiscrepancies(activeFacts, options.nextVolumeOutlineText)
    : [];

  const observations = discrepancies.map((discrepancy) => buildDriftObservation(volume, discrepancy));

  return {
    volume,
    ...(options?.nextVolume ? { nextVolume: options.nextVolume } : {}),
    summaryMarkdown,
    activeFactCount: activeFacts.length,
    openHookCount: openHooks.length,
    resolvedHookCount: resolvedHooks.length,
    discrepancies,
    observations,
  };
}

export function upsertVolumeSummaryMarkdown(
  existingMarkdown: string,
  volumeNumber: number,
  sectionMarkdown: string,
): string {
  const normalizedSection = sectionMarkdown.trim();
  if (!existingMarkdown.trim()) {
    return `${normalizedSection}\n`;
  }

  const lines = existingMarkdown.replace(/\r\n/g, "\n").split("\n");
  const targetHeadingRe = new RegExp(
    `^##\\s+(?:第${volumeNumber}卷|Volume\\s+${volumeNumber})(?=$|[\\s·•:：\\-—(（])`,
    "i",
  );

  let matchStart = -1;
  let matchEnd = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    if (matchStart === -1) {
      if (targetHeadingRe.test(lines[i]!.trim())) {
        matchStart = i;
      }
    } else if (/^##\s+/.test(lines[i]!.trim())) {
      matchEnd = i;
      break;
    }
  }

  if (matchStart === -1) {
    return `${existingMarkdown.replace(/\r\n/g, "\n").trimEnd()}\n\n${normalizedSection}\n`;
  }

  const before = lines.slice(0, matchStart).join("\n").trimEnd();
  const after = lines.slice(matchEnd).join("\n").trimStart();

  const parts = [before, normalizedSection, after].filter((part) => part.length > 0);
  return `${parts.join("\n\n").trimEnd()}\n`;
}

export async function calibrateVolumeBoundary(
  bookDir: string,
  chapterNumber: number,
  snapshot: RuntimeStateSnapshot,
): Promise<VolumeCalibrationReport | null> {
  const volumeMapPath = join(bookDir, "story", "outline", "volume_map.md");
  const volumeMapMarkdown = await readOptionalFile(volumeMapPath);
  if (volumeMapMarkdown === null) return null;

  const boundaries = parseVolumeBoundaries(volumeMapMarkdown);
  const detection = detectVolumeBoundary(chapterNumber, boundaries);
  if (!detection.isVolumeEnd || !detection.volume) {
    return null;
  }

  let nextVolumeOutlineText: string | undefined;
  if (detection.nextVolume) {
    const nextOutlinePath = join(
      bookDir,
      "story",
      "outline",
      `volume${detection.nextVolume.volumeNumber}_chapters.md`,
    );
    const loaded = await readOptionalFile(nextOutlinePath);
    if (loaded !== null) {
      nextVolumeOutlineText = loaded;
    }
  }

  const report = buildVolumeRecapFromSnapshot(snapshot, detection.volume, {
    nextVolume: detection.nextVolume,
    nextVolumeOutlineText,
  });

  const summaryFilePath = join(bookDir, "story", "volume_summaries.md");
  const existingSummaries = (await readOptionalFile(summaryFilePath)) ?? "";
  const nextSummaries = upsertVolumeSummaryMarkdown(
    existingSummaries,
    detection.volume.volumeNumber,
    report.summaryMarkdown,
  );

  await commitAtomicFileSet({
    rootDir: bookDir,
    writes: [
      {
        relativePath: join("story", "volume_summaries.md"),
        content: nextSummaries,
      },
    ],
  });

  return report;
}

function renderVolumeSummarySection(input: {
  readonly volume: VolumeBoundary;
  readonly chapters: RuntimeStateSnapshot["chapterSummaries"]["rows"];
  readonly activeFacts: readonly CurrentStateFact[];
  readonly openHooks: RuntimeStateSnapshot["hooks"]["hooks"];
  readonly resolvedHooks: RuntimeStateSnapshot["hooks"]["hooks"];
}): string {
  const span = input.volume.firstChapter === input.volume.lastChapter
    ? `第${input.volume.firstChapter}章`
    : `第${input.volume.firstChapter}–${input.volume.lastChapter}章`;

  const lines: string[] = [
    `## 第${input.volume.volumeNumber}卷 · ${input.volume.title}`,
    "",
    `> 章节范围：${span}（已归档 ${input.chapters.length} 章）｜活跃事实：${input.activeFacts.length}｜未结伏笔：${input.openHooks.length}｜本卷回收伏笔：${input.resolvedHooks.length}`,
  ];

  if (input.chapters.length > 0) {
    lines.push("", "### 章节脉络");
    for (const row of input.chapters) {
      const eventPart = row.events.trim() || "无事件摘要";
      const statePart = row.stateChanges.trim() ? `（状态变化：${row.stateChanges.trim()}）` : "";
      lines.push(`- 第${row.chapter}章《${row.title.trim()}》：${eventPart}${statePart}`);
    }
  }

  if (input.activeFacts.length > 0) {
    lines.push("", "### 卷末状态快照");
    for (const fact of input.activeFacts) {
      lines.push(`- ${fact.subject} · ${fact.predicate}：${fact.object}`);
    }
  }

  if (input.resolvedHooks.length > 0 || input.openHooks.length > 0) {
    lines.push("", "### 伏笔结算");
    for (const hook of input.resolvedHooks) {
      const payoff = hook.expectedPayoff.trim() || hook.notes.trim() || hook.type;
      lines.push(`- [已回收·第${hook.lastAdvancedChapter}章] ${hook.hookId}：${payoff}`);
    }
    for (const hook of input.openHooks) {
      const payoff = hook.expectedPayoff.trim() || hook.notes.trim() || hook.type;
      lines.push(`- [延续·${hook.status}] ${hook.hookId}（始于第${hook.startChapter}章）：${payoff}`);
    }
  }

  return lines.join("\n");
}

function detectOutlineDiscrepancies(
  activeFacts: readonly CurrentStateFact[],
  nextVolumeOutlineText: string,
): CalibrationDiscrepancy[] {
  const scopeText = selectOutlineRecapScope(nextVolumeOutlineText);
  if (!scopeText.trim()) return [];

  const scopeLines = scopeText.split(/\r?\n/);
  const discrepancies: CalibrationDiscrepancy[] = [];
  const seenKeys = new Set<string>();

  for (const fact of activeFacts) {
    const key = `${fact.subject}.${fact.predicate}`;
    if (seenKeys.has(key)) continue;

    const foundValue = findFactValueInScope(fact, scopeLines);
    if (foundValue === null) continue;

    if (!valuesAlign(fact.object, foundValue)) {
      seenKeys.add(key);
      discrepancies.push({
        key,
        expectedFromState: fact.object,
        foundInOutline: foundValue,
        detail: `${fact.subject} ${fact.predicate}: state expects "${fact.object}" (ch.${fact.sourceChapter}), but next volume outline specifies "${foundValue}".`,
      });
    }
  }

  return discrepancies;
}

function selectOutlineRecapScope(outlineText: string): string {
  const lines = outlineText.replace(/\r\n/g, "\n").split("\n");

  const recapBlocks: string[] = [];
  let inRecap = false;
  let recapLevel = 0;

  for (const line of lines) {
    const headingMatch = /^(#{1,3})\s+/.exec(line.trim());
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      if (RECAP_SECTION_HEADING_RE.test(line.trim())) {
        inRecap = true;
        recapLevel = level;
        recapBlocks.push(line);
        continue;
      }
      if (inRecap && level <= recapLevel) {
        inRecap = false;
      }
    }
    if (inRecap) {
      recapBlocks.push(line);
    }
  }

  if (recapBlocks.length > 0) {
    return recapBlocks.join("\n");
  }

  // If there is no explicit recap heading, prefer any preamble before the first chapter outline.
  const firstChapterLine = lines.findIndex((line) => CHAPTER_HEADING_LINE_RE.test(line.trim()));
  if (firstChapterLine > 0) {
    const preamble = lines.slice(0, firstChapterLine).join("\n").trim();
    const withoutDocTitle = preamble.replace(/^#\s+.*$/m, "").trim();
    if (withoutDocTitle) return preamble;
  }

  return outlineText;
}

function findFactValueInScope(fact: CurrentStateFact, lines: readonly string[]): string | null {
  const subjectEscaped = escapeRegExp(fact.subject);
  const predicateEscaped = escapeRegExp(fact.predicate);

  const inlineRe = new RegExp(
    `${subjectEscaped}(?:的|'s)?[\\s·•\\-—:：/()（）]{0,12}${predicateEscaped}\\s*(?:[:：=＝]|为|是|停留在|达到|达|降至|处于|\\s|(?=\\d))\\s*([^，,。；;、\\n|]+)`,
    "i",
  );
  const subsectionPredicateRe = new RegExp(
    `^(?:[-*+•]\\s*)?${predicateEscaped}\\s*(?:[:：=＝]|为|是|停留在|达到|达|降至|处于|\\s|(?=\\d))\\s*([^，,。；;、\\n|]+)`,
    "i",
  );

  let activeHeading = "";

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (/^#{1,4}\s+/.test(trimmed)) {
      activeHeading = trimmed;
      continue;
    }

    // Markdown table row: | subject | predicate | value |
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      const cells = trimmed
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim());
      if (
        cells.length >= 3
        && cells[0]!.toLowerCase() === fact.subject.toLowerCase()
        && cells[1]!.toLowerCase() === fact.predicate.toLowerCase()
      ) {
        const value = cleanExtractedValue(cells[2]!);
        if (value) return value;
      }
      continue;
    }

    const inlineMatch = inlineRe.exec(trimmed);
    if (inlineMatch?.[1]) {
      const value = cleanExtractedValue(inlineMatch[1]);
      if (value) return value;
    }

    if (activeHeading.toLowerCase().includes(fact.subject.toLowerCase())) {
      const subMatch = subsectionPredicateRe.exec(trimmed);
      if (subMatch?.[1]) {
        const value = cleanExtractedValue(subMatch[1]);
        if (value) return value;
      }
    }
  }

  return null;
}

function valuesAlign(expected: string, found: string): boolean {
  const normExpected = normalizeFactValue(expected);
  const normFound = normalizeFactValue(found);
  if (normExpected === normFound) return true;

  const expectedNumbers = extractNumbers(normExpected);
  const foundNumbers = extractNumbers(normFound);

  if (expectedNumbers.length > 0 && foundNumbers.length > 0) {
    // Compare the primary numeric value (e.g., "72" vs "50", or "72/100" vs "50/100").
    if (expectedNumbers[0] !== foundNumbers[0]) {
      return false;
    }
    // If both contain non-numeric qualifiers (e.g. "筑基3层" vs "练气3层"), compare stripped text too.
    const expectedAlpha = stripNumbersAndUnits(normExpected);
    const foundAlpha = stripNumbersAndUnits(normFound);
    if (expectedAlpha && foundAlpha && !expectedAlpha.includes(foundAlpha) && !foundAlpha.includes(expectedAlpha)) {
      return false;
    }
    return true;
  }

  if (expectedNumbers.length > 0 !== foundNumbers.length > 0) {
    return false;
  }

  return normExpected.includes(normFound) || normFound.includes(normExpected);
}

function buildDriftObservation(
  volume: VolumeBoundary,
  discrepancy: CalibrationDiscrepancy,
): Observation {
  return ObservationSchema.parse({
    code: "volume-recap-drift",
    summary: `Volume ${volume.volumeNumber} recap drift on ${discrepancy.key}: state expects "${discrepancy.expectedFromState}", next outline has "${discrepancy.foundInOutline}".`,
    evidence: [
      `volume=${volume.volumeNumber}`,
      `key=${discrepancy.key}`,
      `expected=${discrepancy.expectedFromState}`,
      `found=${discrepancy.foundInOutline}`,
    ],
    category: "quality",
    assessment: "issue",
  });
}

function parseVolumeHeadingLine(line: string): { readonly volumeNumber: number; readonly title: string } | null {
  const zhMatch = VOLUME_HEADING_ZH_RE.exec(line);
  if (zhMatch) {
    const volumeNumber = parseChineseOrArabicInteger(zhMatch[1]!);
    if (volumeNumber === null || volumeNumber < 1) return null;
    const title = cleanVolumeTitle(zhMatch[2] ?? zhMatch[3] ?? "");
    return { volumeNumber, title };
  }

  const enMatch = VOLUME_HEADING_EN_RE.exec(line);
  if (enMatch) {
    const volumeNumber = Number.parseInt(enMatch[1]!, 10);
    if (!Number.isInteger(volumeNumber) || volumeNumber < 1) return null;
    const title = cleanVolumeTitle(enMatch[2] ?? enMatch[3] ?? "");
    return { volumeNumber, title };
  }

  return null;
}

function cleanVolumeTitle(raw: string): string {
  return raw
    .replace(/[（(]\s*(?:第\d+(?:\s*[–—\-~～至到]\s*\d+)?章|Chapters?\s+\d+(?:\s*[–—\-~～to]+\s*\d+)?)\s*[）)]/gi, "")
    .trim();
}

function parseChapterRange(text: string): [number, number] | null {
  const zhMatch = CHAPTER_RANGE_ZH_RE.exec(text);
  if (zhMatch) {
    const start = Number.parseInt(zhMatch[1]!, 10);
    const end = zhMatch[2] ? Number.parseInt(zhMatch[2], 10) : start;
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start) {
      return [start, end];
    }
  }

  const enMatch = CHAPTER_RANGE_EN_RE.exec(text);
  if (enMatch) {
    const start = Number.parseInt(enMatch[1]!, 10);
    const end = enMatch[2] ? Number.parseInt(enMatch[2], 10) : start;
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start) {
      return [start, end];
    }
  }

  return null;
}

function parseChineseOrArabicInteger(token: string): number | null {
  if (/^\d+$/.test(token)) {
    return Number.parseInt(token, 10);
  }

  const digits: Readonly<Record<string, number>> = {
    一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  };

  let total = 0;
  let current = 0;
  for (const ch of token) {
    if (ch in digits) {
      current = digits[ch]!;
    } else if (ch === "十") {
      total += (current || 1) * 10;
      current = 0;
    } else if (ch === "百") {
      total += (current || 1) * 100;
      current = 0;
    } else {
      return null;
    }
  }
  total += current;
  return total > 0 ? total : null;
}

function cleanExtractedValue(raw: string): string {
  return raw
    .trim()
    .replace(/^[「『“"'(\[（]+|[」』”"'\])）]+$/g, "")
    .replace(/[。！!？?]+$/, "")
    .trim();
}

function normalizeFactValue(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function extractNumbers(value: string): number[] {
  const matches = value.match(/-?\d+(?:\.\d+)?/g) ?? [];
  return matches.map((token) => Number(token)).filter((num) => Number.isFinite(num));
}

function stripNumbersAndUnits(value: string): string {
  return value
    .replace(/-?\d+(?:\.\d+)?/g, "")
    .replace(/(?:pts|lv\.?|%|％|\/|点|分|层|级|两|文|枚|个|金币|银币|元)/gi, "")
    .replace(/[\s\-_:：]/g, "")
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function readOptionalFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
