import { Type, type Static } from "@mariozechner/pi-ai";
import type { AgentTool, AgentToolResult } from "@mariozechner/pi-agent-core";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readBookRules } from "../../agents/rules-reader.js";
import { checkCastSimilarity } from "../../models/character-card.js";
import {
  applyChapterPatchTicket,
  GuidanceLedger,
  renderPolishComparisonHtml,
  type PolishComparisonEntry,
} from "../../pipeline/post-production.js";
import { StateManager } from "../../state/manager.js";
import { loadRuntimeStateSnapshot } from "../../state/runtime-state-store.js";
import { calibrateVolumeBoundary } from "../../state/volume-calibration.js";
import { assertSafeBookId } from "../../utils/book-id.js";
import { evaluateHardGuards } from "../../utils/book-hard-guards.js";
import {
  lintChineseProse,
  scanCorpusRepetitions,
  type CorpusChapterInput,
  type CorpusRepetitionReport,
} from "../../utils/chinese-prose-linter.js";
import { readStructuredRoleCards } from "../../utils/outline-paths.js";
import { evaluateOutputHygiene } from "../../utils/output-hygiene.js";

function textResult(text: string, details: Record<string, unknown>): AgentToolResult<Record<string, unknown>> {
  return { content: [{ type: "text", text }], details };
}

function resolveBookId(toolName: string, requestedBookId: string | undefined, activeBookId: string | null): string {
  const resolved = requestedBookId ?? activeBookId ?? undefined;
  if (!resolved) throw new Error(`${toolName} requires bookId when there is no active Work.`);
  const bookId = assertSafeBookId(resolved, `${toolName}.bookId`);
  if (requestedBookId && activeBookId && bookId !== activeBookId) {
    throw new Error(`${toolName} targets ${bookId}, outside active Work ${activeBookId}.`);
  }
  return bookId;
}

const ApplyPatchTicketParams = Type.Object({
  bookId: Type.Optional(Type.String({ description: "Work ID. Omit to use the active Work." })),
  ticketId: Type.String({ minLength: 1, description: "Unique ticket identifier for idempotent application." }),
  chapterNumber: Type.Integer({ minimum: 1, description: "Target chapter number." }),
  replacements: Type.Array(
    Type.Object({
      find: Type.String({ minLength: 1 }),
      replace: Type.String(),
    }),
    { minItems: 1 },
  ),
  note: Type.Optional(Type.String()),
  source: Type.Optional(Type.String()),
  dryRun: Type.Optional(Type.Boolean()),
});

export function createApplyPatchTicketTool(
  projectRoot: string,
  activeBookId: string | null,
): AgentTool<typeof ApplyPatchTicketParams> {
  return {
    name: "apply_chapter_patch_ticket",
    label: "Apply chapter patch ticket",
    description: "Apply an atomic exact-once chapter patch ticket with backup, hard-guard checks, and index sync.",
    parameters: ApplyPatchTicketParams,
    async execute(_toolCallId, params: Static<typeof ApplyPatchTicketParams>) {
      const bookId = resolveBookId("apply_chapter_patch_ticket", params.bookId, activeBookId);
      const bookDir = new StateManager(projectRoot).bookDir(bookId);
      let bookRules;
      try {
        bookRules = (await readBookRules(bookDir)).rules;
      } catch {
        bookRules = undefined;
      }
      const result = await applyChapterPatchTicket(
        bookDir,
        {
          id: params.ticketId,
          chapterNumber: params.chapterNumber,
          replacements: params.replacements,
          ...(params.note ? { note: params.note } : {}),
          ...(params.source ? { source: params.source } : {}),
        },
        { dryRun: params.dryRun, bookRules },
      );
      return textResult(
        `Patch ticket ${result.ticketId} for chapter ${result.chapterNumber}: ${result.status}${result.reason ? ` (${result.reason})` : ""}`,
        { kind: "chapter_patch_ticket", workId: bookId, bookId, ...result },
      );
    },
  };
}

const ManageGuidanceParams = Type.Object({
  bookId: Type.Optional(Type.String({ description: "Work ID. Omit to use the active Work." })),
  operation: Type.Union([Type.Literal("add"), Type.Literal("list"), Type.Literal("cancel")]),
  id: Type.Optional(Type.String({ minLength: 1 })),
  text: Type.Optional(Type.String({ minLength: 1 })),
  chapterNumber: Type.Optional(Type.Integer({ minimum: 0 })),
  expiresAfterChapters: Type.Optional(Type.Integer({ minimum: 1 })),
  supersedes: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
});

export function createManageGuidanceTool(
  projectRoot: string,
  activeBookId: string | null,
): AgentTool<typeof ManageGuidanceParams> {
  return {
    name: "manage_rolling_guidance",
    label: "Manage rolling guidance",
    description: "Add, list, or cancel expiring and superseding rolling writing guidance notes.",
    parameters: ManageGuidanceParams,
    async execute(_toolCallId, params: Static<typeof ManageGuidanceParams>) {
      const bookId = resolveBookId("manage_rolling_guidance", params.bookId, activeBookId);
      const bookDir = new StateManager(projectRoot).bookDir(bookId);
      const ledger = await GuidanceLedger.load(bookDir);

      if (params.operation === "add") {
        if (!params.id || !params.text) {
          throw new Error("Adding rolling guidance requires both id and text.");
        }
        const entry = ledger.add({
          id: params.id,
          text: params.text,
          createdAtChapter: params.chapterNumber ?? 0,
          expiresAfterChapters: params.expiresAfterChapters ?? 10,
          supersedes: params.supersedes,
        });
        await ledger.save(bookDir);
        return textResult(`Added rolling guidance ${entry.id}.`, {
          kind: "rolling_guidance",
          operation: "add",
          workId: bookId,
          entry,
        });
      }

      if (params.operation === "cancel") {
        if (!params.id) throw new Error("Cancelling rolling guidance requires id.");
        const cancelled = ledger.cancel(params.id);
        await ledger.save(bookDir);
        return textResult(
          cancelled ? `Cancelled guidance ${params.id}.` : `Guidance ${params.id} not found.`,
          { kind: "rolling_guidance", operation: "cancel", workId: bookId, id: params.id, cancelled },
        );
      }

      const entries = params.chapterNumber !== undefined
        ? ledger.activeForChapter(params.chapterNumber)
        : ledger.allEntries();
      return textResult(`Loaded ${entries.length} guidance entry(s).`, {
        kind: "rolling_guidance",
        operation: "list",
        workId: bookId,
        entries,
      });
    },
  };
}

const PostProdAuditParams = Type.Object({
  bookId: Type.Optional(Type.String({ description: "Work ID. Omit to use the active Work." })),
  action: Type.Union([
    Type.Literal("audit"),
    Type.Literal("repetitions"),
    Type.Literal("cast"),
    Type.Literal("calibrate"),
    Type.Literal("compare"),
  ]),
  chapters: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
  chapterNumber: Type.Optional(Type.Integer({ minimum: 1 })),
  outputHtmlPath: Type.Optional(Type.String({ minLength: 1 })),
  jaccardThreshold: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  includeRepetitions: Type.Optional(Type.Boolean()),
  intraChapterTicThreshold: Type.Optional(Type.Integer({ minimum: 1 })),
  minClauseChapters: Type.Optional(Type.Integer({ minimum: 1 })),
  minNgramChapters: Type.Optional(Type.Integer({ minimum: 1 })),
  excludedTerms: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
});

async function collectExcludedTerms(
  bookDir: string,
  extraTerms?: readonly string[],
): Promise<string[]> {
  const terms = new Set<string>();
  try {
    const cards = await readStructuredRoleCards(bookDir);
    for (const card of cards) {
      const name = card.name.trim();
      if (name) terms.add(name);
    }
  } catch {
    // Role cards are optional; continue with explicit terms only.
  }
  for (const raw of extraTerms ?? []) {
    const trimmed = raw.trim();
    if (trimmed) terms.add(trimmed);
  }
  return [...terms];
}

function summarizeRepetitionHighlights(report: CorpusRepetitionReport): string {
  const parts: string[] = [];
  if (report.hotspotChapters.length > 0) {
    const topHotspots = report.hotspotChapters
      .slice(0, 5)
      .map(
        (chapter) =>
          `Ch.${chapter.chapterNumber} (${chapter.tics.map((t) => `${t.id}:${t.count}`).join(",")})`,
      )
      .join("; ");
    parts.push(`Hotspots: ${topHotspots}`);
  }
  if (report.repeatedClauses.length > 0) {
    const topClauses = report.repeatedClauses
      .slice(0, 5)
      .map((item) => `「${item.clause}」(${item.chapterCount}ch)`)
      .join(", ");
    parts.push(`Top repeated clauses: ${topClauses}`);
  }
  return parts.join(" | ");
}

export function createPostProdAuditTool(
  projectRoot: string,
  activeBookId: string | null,
): AgentTool<typeof PostProdAuditParams> {
  return {
    name: "post_production_inspect",
    label: "Post-production inspect",
    description: "Run local Chinese AI-prose lint, corpus repetition & micro-action tic scanning, output-hygiene & hard-guard audit, cast differentiation similarity check, volume calibration, or HTML comparison export.",
    parameters: PostProdAuditParams,
    async execute(_toolCallId, params: Static<typeof PostProdAuditParams>) {
      const bookId = resolveBookId("post_production_inspect", params.bookId, activeBookId);
      const state = new StateManager(projectRoot);
      const bookDir = state.bookDir(bookId);

      if (params.action === "cast") {
        const cards = await readStructuredRoleCards(bookDir);
        const report = checkCastSimilarity(cards, { jaccardThreshold: params.jaccardThreshold });
        return textResult(
          `Checked ${report.checkedCount} role cards: ${report.collisions.length} similarity collision(s).`,
          { kind: "cast_similarity", workId: bookId, ...report },
        );
      }

      if (params.action === "calibrate") {
        const snapshot = await loadRuntimeStateSnapshot(bookDir);
        const targetChapter = params.chapterNumber ?? snapshot.manifest.lastAppliedChapter;
        const report = await calibrateVolumeBoundary(bookDir, targetChapter, snapshot);
        return textResult(
          report
            ? `Calibrated volume ${report.volume.volumeNumber} at chapter ${targetChapter}: ${report.discrepancies.length} discrepancy(s).`
            : `Chapter ${targetChapter} is not a volume boundary (or volume_map.md is absent).`,
          { kind: "volume_calibration", workId: bookId, chapterNumber: targetChapter, report },
        );
      }

      const chaptersDir = join(bookDir, "chapters");
      let chapterFiles: string[] = [];
      try {
        chapterFiles = (await readdir(chaptersDir))
          .filter((name) => /^\d{4}_.*\.md$/.test(name))
          .sort();
      } catch {
        chapterFiles = [];
      }
      const chapterFilter = params.chapters ? new Set(params.chapters) : null;
      const selected = chapterFiles.filter((file) => {
        const num = parseInt(file.slice(0, 4), 10);
        return chapterFilter ? chapterFilter.has(num) : true;
      });

      if (params.action === "compare") {
        const backupDir = join(bookDir, "story", "patch_backups");
        let backupFiles: string[] = [];
        try {
          backupFiles = await readdir(backupDir);
        } catch {
          backupFiles = [];
        }
        const entries: PolishComparisonEntry[] = [];
        for (const file of selected) {
          const num = parseInt(file.slice(0, 4), 10);
          const prefix = `${file.slice(0, 4)}.`;
          const backup = backupFiles.find((b) => b.startsWith(prefix) && b.endsWith(".md"));
          const after = await readFile(join(chaptersDir, file), "utf-8");
          const before = backup ? await readFile(join(backupDir, backup), "utf-8") : after;
          const title = file.replace(/^\d{4}_/, "").replace(/\.md$/, "");
          entries.push({ chapterNumber: num, title, before, after });
        }
        const html = renderPolishComparisonHtml(entries);
        const outPath = params.outputHtmlPath ?? join(bookDir, "story", "polish-compare.html");
        await writeFile(outPath, html, "utf-8");
        return textResult(`Wrote comparison HTML for ${entries.length} chapter(s) to ${outPath}.`, {
          kind: "polish_compare",
          workId: bookId,
          chapterCount: entries.length,
          outputHtmlPath: outPath,
        });
      }

      if (params.action === "repetitions") {
        const chapterInputs: CorpusChapterInput[] = [];
        for (const file of selected) {
          const num = parseInt(file.slice(0, 4), 10);
          const text = await readFile(join(chaptersDir, file), "utf-8");
          chapterInputs.push({ chapterNumber: num, text });
        }
        const excludedTerms = await collectExcludedTerms(bookDir, params.excludedTerms);
        const report = scanCorpusRepetitions(chapterInputs, {
          excludedTerms,
          intraChapterTicThreshold: params.intraChapterTicThreshold,
          minClauseChapters: params.minClauseChapters,
          minNgramChapters: params.minNgramChapters,
        });
        const highlights = summarizeRepetitionHighlights(report);
        const summary =
          `Scanned ${report.chapterCount} chapter(s) for repetitions: ` +
          `${report.hotspotChapters.length} hotspot chapter(s) (tic >= ${report.intraChapterTicThreshold}), ` +
          `${report.repeatedClauses.length} repeated clause(s) (>= ${report.minClauseChapters} chapters), ` +
          `${report.repeatedNgrams.length} repeated 4-gram(s).` +
          (highlights ? ` ${highlights}.` : "");
        return textResult(summary, {
          kind: "corpus_repetitions",
          workId: bookId,
          ...report,
        });
      }

      let bookRules;
      try {
        bookRules = (await readBookRules(bookDir)).rules;
      } catch {
        bookRules = undefined;
      }

      const results = [];
      const chapterInputs: CorpusChapterInput[] = [];
      let totalDensity = 0;
      let hygieneCount = 0;
      let guardCount = 0;
      for (const file of selected) {
        const num = parseInt(file.slice(0, 4), 10);
        const raw = await readFile(join(chaptersDir, file), "utf-8");
        chapterInputs.push({ chapterNumber: num, text: raw });
        const lint = lintChineseProse(raw, {
          ...(params.intraChapterTicThreshold !== undefined
            ? { intraChapterTicThreshold: params.intraChapterTicThreshold }
            : {}),
        });
        const hygiene = evaluateOutputHygiene(raw, { allowMarkdownLists: true, checkTruncation: true });
        const guards = evaluateHardGuards(raw, bookRules);
        totalDensity += lint.densityPer1k;
        hygieneCount += hygiene.length;
        guardCount += guards.length;
        if (
          hygiene.length > 0 ||
          guards.length > 0 ||
          lint.densityPer1k > 1.5 ||
          lint.intraChapterTics.length > 0
        ) {
          results.push({
            chapterNumber: num,
            densityPer1k: lint.densityPer1k,
            ...(lint.intraChapterTics.length > 0 ? { intraChapterTics: lint.intraChapterTics } : {}),
            hygieneViolations: hygiene,
            hardGuardViolations: guards,
          });
        }
      }
      const averageDensityPer1k = selected.length > 0 ? +(totalDensity / selected.length).toFixed(2) : 0;

      let repetitions: CorpusRepetitionReport | undefined;
      if (chapterInputs.length >= 2 || params.includeRepetitions === true) {
        const excludedTerms = await collectExcludedTerms(bookDir, params.excludedTerms);
        repetitions = scanCorpusRepetitions(chapterInputs, {
          excludedTerms,
          intraChapterTicThreshold: params.intraChapterTicThreshold,
          minClauseChapters: params.minClauseChapters,
          minNgramChapters: params.minNgramChapters,
        });
      }

      let summary =
        `Audited ${selected.length} chapter(s): avg AI density ${averageDensityPer1k}/1k, ` +
        `${hygieneCount} hygiene issue(s), ${guardCount} hard-guard issue(s).`;
      if (repetitions) {
        summary +=
          ` Repetitions: ${repetitions.hotspotChapters.length} hotspot chapter(s), ` +
          `${repetitions.repeatedClauses.length} repeated clause(s), ` +
          `${repetitions.repeatedNgrams.length} repeated 4-gram(s).`;
        const highlights = summarizeRepetitionHighlights(repetitions);
        if (highlights) {
          summary += ` ${highlights}.`;
        }
      }

      return textResult(
        summary,
        {
          kind: "post_prod_audit",
          workId: bookId,
          auditedCount: selected.length,
          averageDensityPer1k,
          hygieneIssueCount: hygieneCount,
          hardGuardIssueCount: guardCount,
          flaggedChapters: results,
          ...(repetitions ? { repetitions } : {}),
        },
      );
    },
  };
}
