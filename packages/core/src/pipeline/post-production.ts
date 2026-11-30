import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { BookRules } from "../models/book-rules.js";
import type { ChapterMeta } from "../models/chapter.js";
import { commitAtomicFileSet } from "../utils/atomic-file-set.js";
import {
  evaluateHardGuards,
  extractBalancedBlocks,
  formatHardGuardFeedback,
} from "../utils/book-hard-guards.js";
import { lintChineseProse } from "../utils/chinese-prose-linter.js";
import { evaluateOutputHygiene, formatRetryFeedback } from "../utils/output-hygiene.js";

const padChapter = (chapterNumber: number): string => String(chapterNumber).padStart(4, "0");
const countNonWhitespace = (text: string): number => text.replace(/\s+/g, "").length;
const sha1Hex = (text: string): string => createHash("sha1").update(text).digest("hex");

function isSystemOnlyParagraph(paragraph: string): boolean {
  const blocks = extractBalancedBlocks(paragraph, "【", "】");
  if (blocks.length === 0) return false;
  let rest = paragraph;
  for (const block of blocks) {
    rest = rest.replace(block, "");
  }
  return rest.trim() === "";
}

function splitTitleAndBody(content: string): { readonly titleLine: string; readonly body: string } {
  const normalized = content.replace(/\r\n/g, "\n");
  const firstNewline = normalized.indexOf("\n");
  if (firstNewline === -1) {
    return normalized.trimStart().startsWith("#")
      ? { titleLine: normalized.trim(), body: "" }
      : { titleLine: "", body: normalized };
  }
  const firstLine = normalized.slice(0, firstNewline);
  if (firstLine.trimStart().startsWith("#")) {
    return {
      titleLine: firstLine.trim(),
      body: normalized.slice(firstNewline + 1).replace(/^\n+/, ""),
    };
  }
  return { titleLine: "", body: normalized };
}

export interface ProtectedLineRange {
  /** 1-based inclusive line index in the chapter body (excluding the # title line). */
  readonly startLine: number;
  /** 1-based inclusive line index in the chapter body (excluding the # title line). */
  readonly endLine: number;
}

export interface MaskedChapter {
  readonly titleLine: string;
  readonly maskedProse: string;
  readonly placeholders: ReadonlyMap<string, string>;
}

/**
 * Isolate protected line ranges (e.g. finalized specialty scenes) and balanced
 * system-banner paragraphs (`【...】`) behind unique placeholders so segmented
 * prose polishing can never accidentally alter or drop them.
 */
export function extractProtectedSegments(
  content: string,
  protectedRanges: readonly ProtectedLineRange[] = [],
): MaskedChapter {
  const { titleLine, body } = splitTitleAndBody(content);
  const placeholders = new Map<string, string>();
  let workingBody = body;

  if (protectedRanges.length > 0) {
    const lines = workingBody.split("\n");
    const sorted = [...protectedRanges].sort((a, b) => a.startLine - b.startLine);
    const outLines: string[] = [];
    let rangeIndex = 0;
    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const range = sorted[rangeIndex];
      if (range && lineNo === range.startLine) {
        const endIdx = Math.min(lines.length, Math.max(range.startLine, range.endLine));
        const snippet = lines.slice(i, endIdx).join("\n");
        const token = `〔SCENE${rangeIndex + 1}〕`;
        placeholders.set(token, snippet);
        outLines.push(token);
        i = endIdx - 1;
        rangeIndex++;
      } else {
        outLines.push(lines[i]!);
      }
    }
    workingBody = outLines.join("\n");
  }

  const paragraphs = workingBody
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  let sysCounter = 0;
  const maskedParagraphs = paragraphs.map((paragraph) => {
    if (isSystemOnlyParagraph(paragraph)) {
      sysCounter++;
      const token = `〔SYS${sysCounter}〕`;
      placeholders.set(token, paragraph);
      return token;
    }
    return paragraph;
  });

  return {
    titleLine,
    maskedProse: maskedParagraphs.join("\n\n"),
    placeholders,
  };
}

export function splitMaskedProseChunks(maskedProse: string, targetChunkChars = 1000): string[] {
  const paragraphs = maskedProse
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (paragraphs.length === 0) return [];

  const chunks: string[][] = [];
  let current: string[] = [];
  for (const paragraph of paragraphs) {
    current.push(paragraph);
    if (countNonWhitespace(current.join("")) >= targetChunkChars) {
      chunks.push(current);
      current = [];
    }
  }
  if (current.length > 0) {
    if (chunks.length > 0 && countNonWhitespace(current.join("")) < Math.floor(targetChunkChars * 0.4)) {
      chunks[chunks.length - 1]!.push(...current);
    } else {
      chunks.push(current);
    }
  }
  return chunks.map((group) => group.join("\n\n"));
}

export function reassemblePolishedChapter(
  titleLine: string,
  chunks: readonly string[],
  placeholders: ReadonlyMap<string, string>,
): string {
  let body = chunks.join("\n\n");
  for (const [token, original] of placeholders.entries()) {
    const occurrences = body.split(token).length - 1;
    if (occurrences !== 1) {
      throw new Error(`Placeholder ${token} expected exactly once during reassembly, found ${occurrences}`);
    }
    body = body.replace(token, () => original);
  }
  const leftover = body.match(/〔(?:SCENE|SYS|亲密戏|系统|提示)_?\d*〕/g);
  if (leftover && leftover.length > 0) {
    throw new Error(`Unresolved placeholder token(s) remained after reassembly: ${leftover.join(", ")}`);
  }
  const trimmed = body.trim();
  return titleLine ? `${titleLine}\n\n${trimmed}\n` : `${trimmed}\n`;
}

export interface PolishChunkContext {
  readonly index: number;
  readonly total: number;
  readonly expectedPlaceholders: readonly string[];
  readonly previousFeedback?: string;
  readonly prevTail: string;
  readonly nextHead: string;
}

export interface PolishChapterParams {
  readonly content: string;
  readonly bookRules?: BookRules;
  readonly protectedRanges?: readonly ProtectedLineRange[];
  readonly targetChunkChars?: number;
  readonly maxAttemptsPerChunk?: number;
  readonly bannedPhrases?: readonly string[];
  readonly maxAiDensityPer1k?: number;
  readonly rewriteChunk: (chunk: string, context: PolishChunkContext) => Promise<string>;
  readonly verifyFacts?: (originalChunk: string, rewrittenChunk: string) => Promise<readonly string[]>;
}

export interface PolishChapterResult {
  readonly polishedContent: string;
  readonly changedChunks: number;
  readonly keptChunks: number;
  readonly totalChunks: number;
  readonly aiDensityBefore: number;
  readonly aiDensityAfter: number;
  readonly charCountBefore: number;
  readonly charCountAfter: number;
}

export async function polishChapterSegmented(params: PolishChapterParams): Promise<PolishChapterResult> {
  const masked = extractProtectedSegments(params.content, params.protectedRanges);
  const chunks = splitMaskedProseChunks(masked.maskedProse, params.targetChunkChars ?? 1000);
  const maxAttempts = Math.max(1, params.maxAttemptsPerChunk ?? 3);
  const maxDensity = params.maxAiDensityPer1k ?? 1.5;
  const allTokens = [...masked.placeholders.keys()];

  const outputChunks: string[] = [];
  let changedChunks = 0;
  let keptChunks = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const expectedPlaceholders = allTokens.filter((token) => chunk.includes(token));
    const origDensity = lintChineseProse(chunk).densityPer1k;
    let accepted: string | null = null;
    let feedback: string | undefined;

    for (let attempt = 1; attempt <= maxAttempts && accepted === null; attempt++) {
      const candidate = (await params.rewriteChunk(chunk, {
        index: i + 1,
        total: chunks.length,
        expectedPlaceholders,
        previousFeedback: feedback,
        prevTail: outputChunks.length > 0 ? outputChunks[outputChunks.length - 1]!.slice(-350) : "",
        nextHead: i + 1 < chunks.length ? chunks[i + 1]!.slice(0, 250) : "",
      })).trim();

      const feedbackParts: string[] = [];
      const hygiene = evaluateOutputHygiene(candidate, {
        expectedPlaceholders,
        checkTruncation: true,
        allowMarkdownLists: false,
      });
      if (hygiene.length > 0) {
        feedbackParts.push(formatRetryFeedback(hygiene));
      }
      const guards = evaluateHardGuards(candidate, params.bookRules, { baselineText: chunk });
      if (guards.length > 0) {
        feedbackParts.push(formatHardGuardFeedback(guards));
      }
      const lint = lintChineseProse(candidate, {
        bannedPhrases: params.bannedPhrases,
        maxDensityPer1k: Math.max(maxDensity, origDensity),
      });
      if (lint.densityPer1k > Math.max(maxDensity, origDensity)) {
        feedbackParts.push(
          `[ai-density] AI cliché density regressed (${origDensity} -> ${lint.densityPer1k} per 1k chars).`,
        );
      }
      const totalBanned = Object.values(lint.cooldownHits).reduce((sum, n) => sum + n, 0);
      if (totalBanned > 2) {
        feedbackParts.push(`[cliche-cooldown] Overused cooldown phrases: ${Object.keys(lint.cooldownHits).join(", ")}`);
      }
      if (feedbackParts.length === 0 && params.verifyFacts) {
        const factIssues = await params.verifyFacts(chunk, candidate);
        if (factIssues.length > 0) {
          feedbackParts.push(`Fact verification failed:\n${factIssues.map((item) => `- ${item}`).join("\n")}`);
        }
      }

      if (feedbackParts.length === 0) {
        accepted = candidate;
      } else {
        feedback = feedbackParts.join("\n");
      }
    }

    if (accepted !== null) {
      outputChunks.push(accepted);
      changedChunks++;
    } else {
      outputChunks.push(chunk);
      keptChunks++;
    }
  }

  const polishedContent = reassemblePolishedChapter(masked.titleLine, outputChunks, masked.placeholders);
  const { body: beforeBody } = splitTitleAndBody(params.content);
  const { body: afterBody } = splitTitleAndBody(polishedContent);

  return {
    polishedContent,
    changedChunks,
    keptChunks,
    totalChunks: chunks.length,
    aiDensityBefore: lintChineseProse(beforeBody).densityPer1k,
    aiDensityAfter: lintChineseProse(afterBody).densityPer1k,
    charCountBefore: countNonWhitespace(beforeBody),
    charCountAfter: countNonWhitespace(afterBody),
  };
}

export interface PolishComparisonEntry {
  readonly chapterNumber: number;
  readonly title: string;
  readonly before: string;
  readonly after: string;
  readonly meta?: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderPolishComparisonHtml(entries: readonly PolishComparisonEntry[]): string {
  const nav = entries
    .map((entry) => `<a href="#c${entry.chapterNumber}">${entry.chapterNumber}</a>`)
    .join("");
  const sections = entries
    .map(
      (entry) =>
        `<section id="c${entry.chapterNumber}"><h2>第 ${entry.chapterNumber} 章 ${escapeHtml(entry.title)}</h2>`
        + (entry.meta ? `<p class="meta">${escapeHtml(entry.meta)}</p>` : "")
        + `<div class="cols"><div><h3>Before</h3><pre>${escapeHtml(entry.before)}</pre></div>`
        + `<div><h3>After</h3><pre>${escapeHtml(entry.after)}</pre></div></div></section>`,
    )
    .join("\n");
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>InkOS Polish Comparison (${entries.length})</title><style>
body{margin:0;font:15px/1.8 -apple-system,"PingFang SC",sans-serif;background:#faf8f5;color:#222}
header{position:sticky;top:0;background:#fff;border-bottom:1px solid #ddd;padding:10px 16px}
h1{font-size:17px;margin:0 0 6px}nav{display:flex;flex-wrap:wrap;gap:6px}
nav a{font-size:13px;padding:1px 7px;border:1px solid #ccc;border-radius:5px;color:#333;text-decoration:none}
section{padding:12px 16px;border-bottom:1px solid #ddd}h2{font-size:17px;margin:4px 0}
.meta{color:#a05a2c;margin:0 0 8px;font-size:13px}.cols{display:grid;grid-template-columns:1fr 1fr;gap:12px}
pre{white-space:pre-wrap;font:inherit;margin:0;background:#fff;border:1px solid #e3ddd3;padding:10px;border-radius:6px;max-height:80vh;overflow:auto}
@media(max-width:800px){.cols{grid-template-columns:1fr}}
@media(prefers-color-scheme:dark){body{background:#1b1a19;color:#ddd}header{background:#242322;border-color:#3a3836}pre{background:#222;border-color:#3a3836}nav a{color:#ccc;border-color:#555}}
</style><header><h1>InkOS Polish Comparison (${entries.length} chapters)</h1><nav>${nav}</nav></header>${sections}</html>`;
}

// === Atomic Chapter Patch Queue ===

export const ChapterPatchReplacementSchema = z.object({
  find: z.string().min(1),
  replace: z.string(),
}).strict();

export const ChapterPatchTicketSchema = z.object({
  id: z.string().min(1),
  chapterNumber: z.number().int().min(1),
  replacements: z.array(ChapterPatchReplacementSchema).min(1),
  note: z.string().optional(),
  source: z.string().optional(),
}).strict();

export type ChapterPatchReplacement = z.infer<typeof ChapterPatchReplacementSchema>;
export type ChapterPatchTicket = z.infer<typeof ChapterPatchTicketSchema>;

export interface PatchApplyResult {
  readonly ticketId: string;
  readonly chapterNumber: number;
  readonly status: "applied" | "dry-run-ok" | "already-processed" | "rejected";
  readonly reason?: string;
  readonly touchedChars: number;
  readonly wordCountBefore?: number;
  readonly wordCountAfter?: number;
  readonly backupPath?: string;
}

async function resolveChapterFilePath(bookDir: string, chapterNumber: number): Promise<string | null> {
  const chaptersDir = join(bookDir, "chapters");
  const prefix = `${padChapter(chapterNumber)}_`;
  let files: string[];
  try {
    files = await readdir(chaptersDir);
  } catch {
    return null;
  }
  const match = files.find((file) => file.startsWith(prefix) && file.endsWith(".md"));
  return match ? join(chaptersDir, match) : null;
}

async function readProcessedPatchIds(bookDir: string): Promise<Set<string>> {
  try {
    const raw = await readFile(join(bookDir, "story", "patch_processed.json"), "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === "string")) : new Set();
  } catch {
    return new Set();
  }
}

export async function applyChapterPatchTicket(
  bookDir: string,
  rawTicket: ChapterPatchTicket,
  options?: {
    readonly dryRun?: boolean;
    readonly bookRules?: BookRules;
    readonly maxTouchedChars?: number;
  },
): Promise<PatchApplyResult> {
  const ticket = ChapterPatchTicketSchema.parse(rawTicket);
  const processed = await readProcessedPatchIds(bookDir);
  if (processed.has(ticket.id)) {
    return {
      ticketId: ticket.id,
      chapterNumber: ticket.chapterNumber,
      status: "already-processed",
      touchedChars: 0,
    };
  }

  const chapterPath = await resolveChapterFilePath(bookDir, ticket.chapterNumber);
  if (!chapterPath) {
    return {
      ticketId: ticket.id,
      chapterNumber: ticket.chapterNumber,
      status: "rejected",
      reason: `Chapter ${ticket.chapterNumber} file not found`,
      touchedChars: 0,
    };
  }

  const original = await readFile(chapterPath, "utf-8");
  const { titleLine, body } = splitTitleAndBody(original);
  const maxTouched = options?.maxTouchedChars ?? 4000;

  let patchedBody = body;
  let touchedChars = 0;
  for (const [idx, item] of ticket.replacements.entries()) {
    const hits = patchedBody.split(item.find).length - 1;
    if (hits !== 1) {
      return {
        ticketId: ticket.id,
        chapterNumber: ticket.chapterNumber,
        status: "rejected",
        reason: `Replacement #${idx + 1} expected exact-once match in chapter body, found ${hits}`,
        touchedChars,
      };
    }
    patchedBody = patchedBody.replace(item.find, () => item.replace);
    touchedChars += Math.max(item.find.length, item.replace.length);
  }

  if (touchedChars > maxTouched) {
    return {
      ticketId: ticket.id,
      chapterNumber: ticket.chapterNumber,
      status: "rejected",
      reason: `Patch touched ${touchedChars} chars, exceeding limit ${maxTouched}`,
      touchedChars,
    };
  }

  const hygiene = evaluateOutputHygiene(patchedBody, { allowMarkdownLists: true, checkTruncation: false });
  if (hygiene.length > 0) {
    return {
      ticketId: ticket.id,
      chapterNumber: ticket.chapterNumber,
      status: "rejected",
      reason: formatRetryFeedback(hygiene),
      touchedChars,
    };
  }

  const guards = evaluateHardGuards(patchedBody, options?.bookRules, { baselineText: body });
  if (guards.length > 0) {
    return {
      ticketId: ticket.id,
      chapterNumber: ticket.chapterNumber,
      status: "rejected",
      reason: formatHardGuardFeedback(guards),
      touchedChars,
    };
  }

  const nextContent = titleLine ? `${titleLine}\n\n${patchedBody}` : patchedBody;
  const wordCountBefore = countNonWhitespace(body);
  const wordCountAfter = countNonWhitespace(patchedBody);

  if (options?.dryRun) {
    return {
      ticketId: ticket.id,
      chapterNumber: ticket.chapterNumber,
      status: "dry-run-ok",
      touchedChars,
      wordCountBefore,
      wordCountAfter,
    };
  }

  const backupRelPath = join("story", "patch_backups", `${padChapter(ticket.chapterNumber)}.${sha1Hex(original).slice(0, 8)}.md`);
  const backupPath = join(bookDir, backupRelPath);
  const chapterRelPath = chapterPath.slice(bookDir.length + 1);

  const indexPath = join(bookDir, "chapters", "index.json");
  let updatedIndexJson: string | null = null;
  try {
    const indexRaw = await readFile(indexPath, "utf-8");
    const index = JSON.parse(indexRaw) as ChapterMeta[];
    const nextIndex = index.map((entry) =>
      entry.number === ticket.chapterNumber
        ? { ...entry, wordCount: wordCountAfter, updatedAt: new Date().toISOString() }
        : entry,
    );
    updatedIndexJson = `${JSON.stringify(nextIndex, null, 2)}\n`;
  } catch {
    updatedIndexJson = null;
  }

  processed.add(ticket.id);
  const historyPath = join(bookDir, "story", "patch_history.jsonl");
  let existingHistory = "";
  try {
    existingHistory = await readFile(historyPath, "utf-8");
  } catch {
    existingHistory = "";
  }
  const historyLine = `${JSON.stringify({
    at: new Date().toISOString(),
    ticketId: ticket.id,
    chapterNumber: ticket.chapterNumber,
    source: ticket.source ?? "cli",
    note: ticket.note ?? "",
    touchedChars,
    wordCountBefore,
    wordCountAfter,
    beforeSha1: sha1Hex(original),
    afterSha1: sha1Hex(nextContent),
  })}\n`;

  const writes = [
    { relativePath: backupRelPath, content: original },
    { relativePath: chapterRelPath, content: nextContent },
    { relativePath: join("story", "patch_processed.json"), content: `${JSON.stringify([...processed], null, 2)}\n` },
    { relativePath: join("story", "patch_history.jsonl"), content: existingHistory + historyLine },
    ...(updatedIndexJson !== null ? [{ relativePath: join("chapters", "index.json"), content: updatedIndexJson }] : []),
  ];
  await commitAtomicFileSet({ rootDir: bookDir, writes });

  return {
    ticketId: ticket.id,
    chapterNumber: ticket.chapterNumber,
    status: "applied",
    touchedChars,
    wordCountBefore,
    wordCountAfter,
    backupPath,
  };
}

// === Rolling Guidance Ledger ===

export const GuidanceEntrySchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  createdAtChapter: z.number().int().min(0),
  expiresAfterChapters: z.number().int().min(1),
  supersedes: z.array(z.string().min(1)).optional(),
  status: z.enum(["active", "superseded", "cancelled"]),
  createdAt: z.string().min(1),
}).strict();

export const GuidanceLedgerSchema = z.object({
  version: z.literal(1),
  entries: z.array(GuidanceEntrySchema),
}).strict();

export type GuidanceEntry = z.infer<typeof GuidanceEntrySchema>;

export class GuidanceLedger {
  private entries: GuidanceEntry[];

  constructor(entries: readonly GuidanceEntry[] = []) {
    this.entries = entries.map((e) => GuidanceEntrySchema.parse(e));
  }

  add(params: {
    readonly id: string;
    readonly text: string;
    readonly createdAtChapter: number;
    readonly expiresAfterChapters?: number;
    readonly supersedes?: readonly string[];
  }): GuidanceEntry {
    const supersedeSet = new Set(params.supersedes ?? []);
    if (supersedeSet.size > 0) {
      this.entries = this.entries.map((entry) =>
        supersedeSet.has(entry.id) && entry.status === "active"
          ? { ...entry, status: "superseded" as const }
          : entry,
      );
    }
    const created: GuidanceEntry = GuidanceEntrySchema.parse({
      id: params.id,
      text: params.text.trim(),
      createdAtChapter: params.createdAtChapter,
      expiresAfterChapters: params.expiresAfterChapters ?? 10,
      ...(params.supersedes && params.supersedes.length > 0 ? { supersedes: [...params.supersedes] } : {}),
      status: "active",
      createdAt: new Date().toISOString(),
    });
    this.entries = [...this.entries.filter((e) => e.id !== created.id), created];
    return created;
  }

  cancel(id: string): boolean {
    let found = false;
    this.entries = this.entries.map((entry) => {
      if (entry.id === id) {
        found = true;
        return { ...entry, status: "cancelled" as const };
      }
      return entry;
    });
    return found;
  }

  activeForChapter(chapterNumber: number): GuidanceEntry[] {
    return this.entries.filter(
      (entry) =>
        entry.status === "active"
        && chapterNumber >= entry.createdAtChapter
        && chapterNumber <= entry.createdAtChapter + entry.expiresAfterChapters,
    );
  }

  renderPromptBlock(chapterNumber: number): string {
    const active = this.activeForChapter(chapterNumber);
    if (active.length === 0) return "";
    return [
      "## Active Rolling Guidance",
      ...active.map((entry) => `- [${entry.id}] (valid through ch.${entry.createdAtChapter + entry.expiresAfterChapters}): ${entry.text}`),
    ].join("\n");
  }

  allEntries(): readonly GuidanceEntry[] {
    return this.entries;
  }

  static async load(bookDir: string): Promise<GuidanceLedger> {
    const filePath = join(bookDir, "story", "guidance.json");
    try {
      const raw = await readFile(filePath, "utf-8");
      const parsed = GuidanceLedgerSchema.parse(JSON.parse(raw));
      return new GuidanceLedger(parsed.entries);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT") {
        return new GuidanceLedger();
      }
      throw err;
    }
  }

  async save(bookDir: string): Promise<void> {
    const storyDir = join(bookDir, "story");
    await mkdir(storyDir, { recursive: true });
    const filePath = join(storyDir, "guidance.json");
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    const payload = GuidanceLedgerSchema.parse({ version: 1, entries: this.entries });
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
    await rename(tmpPath, filePath);
  }
}
