import { Command } from "commander";
import {
  createApplyPatchTicketTool,
  createManageGuidanceTool,
  executeExplicitCapabilityTool,
} from "@actalk/inkos-core";
import { findProjectRoot, resolveBookId, log, logError } from "../utils.js";

export const patchCommand = new Command("patch")
  .description("Apply atomic exact-once chapter patches or manage rolling writing guidance");

patchCommand
  .command("apply")
  .description("Apply an exact-once find/replace patch ticket to a chapter with backup and guard checks")
  .argument("[book-id]", "Book ID (auto-detected if only one book)")
  .requiredOption("-c, --chapter <number>", "Target chapter number")
  .requiredOption("--find <text>", "Exact unique substring to locate in chapter body")
  .requiredOption("--replace <text>", "Replacement text")
  .option("--id <ticketId>", "Unique ticket ID for idempotent tracking")
  .option("--note <note>", "Optional revision note")
  .option("--dry-run", "Validate without writing files")
  .option("--json", "Output JSON")
  .action(async (bookIdArg: string | undefined, opts) => {
    try {
      const root = findProjectRoot();
      const bookId = await resolveBookId(bookIdArg, root);
      const chapterNumber = parseInt(opts.chapter, 10);
      const ticketId = opts.id ?? `cli-ch${chapterNumber}-${Date.now()}`;
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: {
          capabilityId: "longform",
          actionId: "apply_chapter_patch_ticket",
          profileId: "longform-novel",
          risk: opts.dryRun ? "read" : "recoverable-write",
        },
        tool: createApplyPatchTicketTool(root, bookId),
        workId: bookId,
        parameters: {
          bookId,
          ticketId,
          chapterNumber,
          replacements: [{ find: opts.find, replace: opts.replace }],
          ...(opts.note ? { note: opts.note } : {}),
          source: "cli",
          dryRun: Boolean(opts.dryRun),
        },
      });
      if (opts.json) {
        log(JSON.stringify(action.data, null, 2));
      } else {
        log(action.summary);
      }
      const status = (action.data as { status?: string }).status;
      if (status === "rejected") process.exit(1);
    } catch (error) {
      if (opts.json) log(JSON.stringify({ error: String(error) }));
      else logError(`Patch failed: ${error}`);
      process.exit(1);
    }
  });

const guidanceCmd = patchCommand
  .command("guidance")
  .description("Manage expiring and superseding rolling writing guidance notes");

guidanceCmd
  .command("add")
  .argument("[book-id]", "Book ID (auto-detected if only one book)")
  .requiredOption("--id <id>", "Unique guidance ID")
  .requiredOption("--text <text>", "Guidance instruction text")
  .option("-c, --chapter <number>", "Chapter number where guidance starts", "0")
  .option("--expires <chapters>", "Number of chapters until guidance expires", "10")
  .option("--supersedes <ids>", "Comma-separated older guidance IDs to mark superseded")
  .option("--json", "Output JSON")
  .action(async (bookIdArg: string | undefined, opts) => {
    try {
      const root = findProjectRoot();
      const bookId = await resolveBookId(bookIdArg, root);
      const supersedes = opts.supersedes
        ? String(opts.supersedes).split(",").map((s: string) => s.trim()).filter(Boolean)
        : undefined;
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: {
          capabilityId: "longform",
          actionId: "manage_rolling_guidance",
          profileId: "longform-novel",
          risk: "recoverable-write",
        },
        tool: createManageGuidanceTool(root, bookId),
        workId: bookId,
        parameters: {
          bookId,
          operation: "add",
          id: opts.id,
          text: opts.text,
          chapterNumber: parseInt(opts.chapter, 10),
          expiresAfterChapters: parseInt(opts.expires, 10),
          ...(supersedes && supersedes.length > 0 ? { supersedes } : {}),
        },
      });
      log(opts.json ? JSON.stringify(action.data, null, 2) : action.summary);
    } catch (error) {
      if (opts.json) log(JSON.stringify({ error: String(error) }));
      else logError(`Guidance add failed: ${error}`);
      process.exit(1);
    }
  });

guidanceCmd
  .command("list")
  .argument("[book-id]", "Book ID (auto-detected if only one book)")
  .option("-c, --chapter <number>", "Filter active guidance for this chapter number")
  .option("--json", "Output JSON")
  .action(async (bookIdArg: string | undefined, opts) => {
    try {
      const root = findProjectRoot();
      const bookId = await resolveBookId(bookIdArg, root);
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: {
          capabilityId: "longform",
          actionId: "manage_rolling_guidance",
          profileId: "longform-novel",
          risk: "read",
        },
        tool: createManageGuidanceTool(root, bookId),
        workId: bookId,
        parameters: {
          bookId,
          operation: "list",
          ...(opts.chapter !== undefined ? { chapterNumber: parseInt(opts.chapter, 10) } : {}),
        },
      });
      log(opts.json ? JSON.stringify(action.data, null, 2) : action.summary);
    } catch (error) {
      if (opts.json) log(JSON.stringify({ error: String(error) }));
      else logError(`Guidance list failed: ${error}`);
      process.exit(1);
    }
  });

guidanceCmd
  .command("cancel")
  .argument("[book-id]", "Book ID (auto-detected if only one book)")
  .requiredOption("--id <id>", "Guidance ID to cancel")
  .option("--json", "Output JSON")
  .action(async (bookIdArg: string | undefined, opts) => {
    try {
      const root = findProjectRoot();
      const bookId = await resolveBookId(bookIdArg, root);
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: {
          capabilityId: "longform",
          actionId: "manage_rolling_guidance",
          profileId: "longform-novel",
          risk: "recoverable-write",
        },
        tool: createManageGuidanceTool(root, bookId),
        workId: bookId,
        parameters: {
          bookId,
          operation: "cancel",
          id: opts.id,
        },
      });
      log(opts.json ? JSON.stringify(action.data, null, 2) : action.summary);
    } catch (error) {
      if (opts.json) log(JSON.stringify({ error: String(error) }));
      else logError(`Guidance cancel failed: ${error}`);
      process.exit(1);
    }
  });
