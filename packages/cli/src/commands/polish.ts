import { Command } from "commander";
import {
  createPostProdAuditTool,
  executeExplicitCapabilityTool,
} from "@actalk/inkos-core";
import { findProjectRoot, resolveBookId, log, logError } from "../utils.js";

function parseChapterRange(spec: string | undefined): number[] | undefined {
  if (!spec?.trim()) return undefined;
  const chapters = new Set<number>();
  for (const token of spec.split(",")) {
    const trimmed = token.trim();
    const range = /^(\d+)-(\d+)$/.exec(trimmed);
    if (range) {
      const start = parseInt(range[1]!, 10);
      const end = parseInt(range[2]!, 10);
      for (let n = start; n <= end; n++) chapters.add(n);
    } else if (/^\d+$/.test(trimmed)) {
      chapters.add(parseInt(trimmed, 10));
    }
  }
  return chapters.size > 0 ? [...chapters].sort((a, b) => a - b) : undefined;
}

export const polishCommand = new Command("polish")
  .description("Post-production inspection: local Chinese prose lint, corpus repetition scan, hygiene/guard audit, cast similarity, volume calibration, and comparison HTML");

polishCommand
  .command("audit")
  .description("Run local AI-cliché density lint, output-hygiene checks, book hard-guard checks, and corpus repetition scans across chapters")
  .argument("[book-id]", "Book ID (auto-detected if only one book)")
  .option("--chapters <spec>", "Chapter list or ranges, e.g. 1-50,72")
  .option("--json", "Output JSON")
  .action(async (bookIdArg: string | undefined, opts) => {
    try {
      const root = findProjectRoot();
      const bookId = await resolveBookId(bookIdArg, root);
      const chapters = parseChapterRange(opts.chapters);
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: {
          capabilityId: "longform",
          actionId: "post_production_inspect",
          profileId: "longform-novel",
          risk: "read",
        },
        tool: createPostProdAuditTool(root, bookId),
        workId: bookId,
        parameters: {
          bookId,
          action: "audit",
          ...(chapters ? { chapters } : {}),
        },
      });
      log(opts.json ? JSON.stringify(action.data, null, 2) : (action.content ?? action.summary));
    } catch (error) {
      if (opts.json) log(JSON.stringify({ error: String(error) }));
      else logError(`Polish audit failed: ${error}`);
      process.exit(1);
    }
  });

polishCommand
  .command("repetitions")
  .description("Scan chapters for micro-action tic hammering, repeated Chinese clauses, and repeated 4-grams")
  .argument("[book-id]", "Book ID (auto-detected if only one book)")
  .option("--chapters <spec>", "Chapter list or ranges, e.g. 1-500")
  .option("--tic-threshold <number>", "Per-chapter micro-action tic hammering threshold (default 6)")
  .option("--min-chapters <number>", "Minimum chapter document frequency for repeated exact clauses")
  .option("--json", "Output JSON")
  .action(async (bookIdArg: string | undefined, opts) => {
    try {
      const root = findProjectRoot();
      const bookId = await resolveBookId(bookIdArg, root);
      const chapters = parseChapterRange(opts.chapters);
      const ticThreshold =
        opts.ticThreshold !== undefined ? Number(opts.ticThreshold) : undefined;
      const minChapters =
        opts.minChapters !== undefined ? Number(opts.minChapters) : undefined;
      if (ticThreshold !== undefined && (!Number.isInteger(ticThreshold) || ticThreshold < 1)) {
        throw new Error(`Invalid --tic-threshold value: ${opts.ticThreshold}`);
      }
      if (minChapters !== undefined && (!Number.isInteger(minChapters) || minChapters < 1)) {
        throw new Error(`Invalid --min-chapters value: ${opts.minChapters}`);
      }
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: {
          capabilityId: "longform",
          actionId: "post_production_inspect",
          profileId: "longform-novel",
          risk: "read",
        },
        tool: createPostProdAuditTool(root, bookId),
        workId: bookId,
        parameters: {
          bookId,
          action: "repetitions",
          ...(chapters ? { chapters } : {}),
          ...(ticThreshold !== undefined ? { intraChapterTicThreshold: ticThreshold } : {}),
          ...(minChapters !== undefined ? { minClauseChapters: minChapters } : {}),
        },
      });
      log(opts.json ? JSON.stringify(action.data, null, 2) : (action.content ?? action.summary));
    } catch (error) {
      if (opts.json) log(JSON.stringify({ error: String(error) }));
      else logError(`Repetition scan failed: ${error}`);
      process.exit(1);
    }
  });

polishCommand
  .command("cast")
  .description("Check structured role-card differentiation similarity across the cast")
  .argument("[book-id]", "Book ID (auto-detected if only one book)")
  .option("--threshold <number>", "Jaccard similarity threshold (0-1)", "0.45")
  .option("--json", "Output JSON")
  .action(async (bookIdArg: string | undefined, opts) => {
    try {
      const root = findProjectRoot();
      const bookId = await resolveBookId(bookIdArg, root);
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: {
          capabilityId: "longform",
          actionId: "post_production_inspect",
          profileId: "longform-novel",
          risk: "read",
        },
        tool: createPostProdAuditTool(root, bookId),
        workId: bookId,
        parameters: {
          bookId,
          action: "cast",
          jaccardThreshold: parseFloat(opts.threshold),
        },
      });
      log(opts.json ? JSON.stringify(action.data, null, 2) : action.summary);
    } catch (error) {
      if (opts.json) log(JSON.stringify({ error: String(error) }));
      else logError(`Cast check failed: ${error}`);
      process.exit(1);
    }
  });

polishCommand
  .command("calibrate")
  .description("Run volume-boundary calibration from canonical runtime state and update story/volume_summaries.md")
  .argument("[book-id]", "Book ID (auto-detected if only one book)")
  .option("-c, --chapter <number>", "Boundary chapter number (defaults to last applied chapter)")
  .option("--json", "Output JSON")
  .action(async (bookIdArg: string | undefined, opts) => {
    try {
      const root = findProjectRoot();
      const bookId = await resolveBookId(bookIdArg, root);
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: {
          capabilityId: "longform",
          actionId: "post_production_inspect",
          profileId: "longform-novel",
          risk: "recoverable-write",
        },
        tool: createPostProdAuditTool(root, bookId),
        workId: bookId,
        parameters: {
          bookId,
          action: "calibrate",
          ...(opts.chapter !== undefined ? { chapterNumber: parseInt(opts.chapter, 10) } : {}),
        },
      });
      log(opts.json ? JSON.stringify(action.data, null, 2) : action.summary);
    } catch (error) {
      if (opts.json) log(JSON.stringify({ error: String(error) }));
      else logError(`Volume calibration failed: ${error}`);
      process.exit(1);
    }
  });

polishCommand
  .command("compare")
  .description("Generate standalone HTML before/after comparison page for patched chapters")
  .argument("[book-id]", "Book ID (auto-detected if only one book)")
  .option("--chapters <spec>", "Chapter list or ranges, e.g. 1-50")
  .option("-o, --output <path>", "Output HTML file path")
  .option("--json", "Output JSON")
  .action(async (bookIdArg: string | undefined, opts) => {
    try {
      const root = findProjectRoot();
      const bookId = await resolveBookId(bookIdArg, root);
      const chapters = parseChapterRange(opts.chapters);
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: {
          capabilityId: "longform",
          actionId: "post_production_inspect",
          profileId: "longform-novel",
          risk: "recoverable-write",
        },
        tool: createPostProdAuditTool(root, bookId),
        workId: bookId,
        parameters: {
          bookId,
          action: "compare",
          ...(chapters ? { chapters } : {}),
          ...(opts.output ? { outputHtmlPath: opts.output } : {}),
        },
      });
      log(opts.json ? JSON.stringify(action.data, null, 2) : action.summary);
    } catch (error) {
      if (opts.json) log(JSON.stringify({ error: String(error) }));
      else logError(`Compare export failed: ${error}`);
      process.exit(1);
    }
  });
