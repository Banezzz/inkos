import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BookRules } from "../models/book-rules.js";
import {
  applyChapterPatchTicket,
  extractProtectedSegments,
  GuidanceLedger,
  polishChapterSegmented,
  reassemblePolishedChapter,
  renderPolishComparisonHtml,
  splitMaskedProseChunks,
} from "../pipeline/post-production.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "inkos-postprod-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("segmented isolated polish", () => {
  it("isolates nested system banners and protected scene ranges and reassembles verbatim", () => {
    const chapter = [
      "# 第461章 测试",
      "",
      "第一段正文描写龙城夜色，风从江面吹过。",
      "",
      "【红颜羁绊：阮青，好感70→80，升为挚爱。解锁红颜天赋【水路】：本地化渠道的深浅缓急，你与她共享同一双眼睛。】",
      "",
      "这里是需要完整保留的特殊场景第一行。",
      "这里是需要完整保留的特殊场景第二行。",
      "",
      "结尾段落收束本章情节。",
    ].join("\n");

    const masked = extractProtectedSegments(chapter, [{ startLine: 5, endLine: 6 }]);
    expect(masked.titleLine).toBe("# 第461章 测试");
    expect(masked.maskedProse).toContain("〔SYS1〕");
    expect(masked.maskedProse).toContain("〔SCENE1〕");
    expect(masked.maskedProse).not.toContain("解锁红颜天赋");
    expect(masked.maskedProse).not.toContain("需要完整保留的特殊场景");

    const chunks = splitMaskedProseChunks(masked.maskedProse, 1000);
    const rebuilt = reassemblePolishedChapter(masked.titleLine, chunks, masked.placeholders);
    expect(rebuilt).toContain("【红颜羁绊：阮青，好感70→80，升为挚爱。解锁红颜天赋【水路】：本地化渠道的深浅缓急，你与她共享同一双眼睛。】");
    expect(rebuilt).toContain("这里是需要完整保留的特殊场景第一行。\n这里是需要完整保留的特殊场景第二行。");
  });

  it("retries chunks with structured feedback when model leaks refusal or drops placeholder", async () => {
    const chapter = [
      "# 第12章 复盘",
      "",
      "空气仿佛凝固了，他深吸一口气，喉结滚动，眼底闪过一丝冷意。",
      "",
      "【系统提示：当前造梦点 500。】",
      "",
      "他不是害怕失败，而是要等一个稳妥的窗口。",
    ].join("\n");

    const rules: BookRules = {
      version: "2",
      prohibitions: ["禁止现实城市名"],
      enableFullCastTracking: true,
      allowedDeviations: [],
      hardGuards: {
        forbiddenPatterns: [{ pattern: "香港|硅谷", label: "real-places" }],
      },
    };

    const feedbacks: Array<string | undefined> = [];
    let calls = 0;
    const result = await polishChapterSegmented({
      content: chapter,
      bookRules: rules,
      maxAttemptsPerChunk: 3,
      rewriteChunk: async (_chunk, ctx) => {
        calls++;
        feedbacks.push(ctx.previousFeedback);
        if (calls === 1) {
          return "抱歉，我不能按这个要求改写；以下是非露骨版本：";
        }
        if (calls === 2) {
          return "屋里安静下来，他端起茶杯喝了一口，准备明天去硅谷。\n\n〔SYS1〕\n\n他要等一个稳妥的窗口。";
        }
        return "屋里安静下来，他端起茶杯喝了一口，神色沉稳。\n\n〔SYS1〕\n\n他要等一个稳妥的窗口。";
      },
    });

    expect(calls).toBe(3);
    expect(feedbacks[0]).toBeUndefined();
    expect(feedbacks[1]).toContain("refusal-leak");
    expect(feedbacks[2]).toContain("硅谷");
    expect(result.changedChunks).toBe(1);
    expect(result.keptChunks).toBe(0);
    expect(result.polishedContent).toContain("【系统提示：当前造梦点 500。】");
    expect(result.polishedContent).not.toContain("硅谷");
    expect(result.aiDensityAfter).toBeLessThan(result.aiDensityBefore);
  });

  it("renders escaped before/after HTML comparison report", () => {
    const html = renderPolishComparisonHtml([
      { chapterNumber: 1, title: "开篇", before: "原文 <tag>", after: "润色后 & 清晰", meta: "ai 1.2 -> 0.1" },
    ]);
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("&lt;tag&gt;");
    expect(html).toContain("&amp;");
    expect(html).toContain('href="#c1"');
  });
});

describe("atomic chapter patch queue & rolling guidance ledger", () => {
  it("applies exact-once patches atomically, backs up original, updates index.json, and enforces idempotency", async () => {
    const bookDir = await makeTempDir();
    await mkdir(join(bookDir, "chapters"), { recursive: true });
    await mkdir(join(bookDir, "story"), { recursive: true });
    const chapterPath = join(bookDir, "chapters", "0005_签约.md");
    await writeFile(
      chapterPath,
      "# 第5章 签约\n\n他在硅谷待过三年，后来回到龙城创业。\n",
      "utf-8",
    );
    await writeFile(
      join(bookDir, "chapters", "index.json"),
      JSON.stringify([{ number: 5, title: "签约", wordCount: 19, status: "draft" }], null, 2),
      "utf-8",
    );

    const rules: BookRules = {
      version: "2",
      prohibitions: [],
      enableFullCastTracking: true,
      allowedDeviations: [],
      hardGuards: {
        forbiddenPatterns: [{ pattern: "硅谷|香港", label: "real-places" }],
      },
    };

    const rejected = await applyChapterPatchTicket(
      bookDir,
      {
        id: "t-bad",
        chapterNumber: 5,
        replacements: [{ find: "他在硅谷待过三年", replace: "他在香港待过三年" }],
      },
      { bookRules: rules },
    );
    expect(rejected.status).toBe("rejected");
    expect(rejected.reason).toContain("香港");

    const applied = await applyChapterPatchTicket(
      bookDir,
      {
        id: "t-fix-1",
        chapterNumber: 5,
        replacements: [{ find: "他在硅谷待过三年", replace: "他在北美西海岸待过三年" }],
        note: "remove real place name",
      },
      { bookRules: rules },
    );
    expect(applied.status).toBe("applied");
    expect(applied.backupPath).toBeTruthy();

    const updated = await readFile(chapterPath, "utf-8");
    expect(updated).toContain("# 第5章 签约");
    expect(updated).toContain("北美西海岸");
    expect(updated).not.toContain("硅谷");

    const index = JSON.parse(await readFile(join(bookDir, "chapters", "index.json"), "utf-8")) as Array<{ wordCount: number }>;
    expect(index[0]!.wordCount).toBe(applied.wordCountAfter);

    const duplicate = await applyChapterPatchTicket(bookDir, {
      id: "t-fix-1",
      chapterNumber: 5,
      replacements: [{ find: "北美西海岸", replace: "海外" }],
    });
    expect(duplicate.status).toBe("already-processed");
  });

  it("tracks rolling guidance expiration, superseding, and persistence", async () => {
    const bookDir = await makeTempDir();
    const ledger = new GuidanceLedger();
    ledger.add({
      id: "g-old-len",
      text: "每章严格 5000-5500 字",
      createdAtChapter: 100,
      expiresAfterChapters: 20,
    });
    ledger.add({
      id: "g-new-len",
      text: "每章 4500-10000 字均可，废止旧字数上限",
      createdAtChapter: 105,
      expiresAfterChapters: 15,
      supersedes: ["g-old-len"],
    });
    await ledger.save(bookDir);

    const reloaded = await GuidanceLedger.load(bookDir);
    const activeAt110 = reloaded.activeForChapter(110);
    expect(activeAt110.map((e) => e.id)).toEqual(["g-new-len"]);
    expect(reloaded.renderPromptBlock(110)).toContain("g-new-len");
    expect(reloaded.activeForChapter(130)).toEqual([]);
  });
});
