import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  StateManager,
  createApplyPatchTicketTool,
  createManageGuidanceTool,
  createPostProdAuditTool,
  createWorkManifest,
  executeExplicitCapabilityTool,
  saveWorkManifest,
} from "@actalk/inkos-core";
import { createProgram } from "../program.js";

const tempDirs: string[] = [];

async function makeTempProject(): Promise<{ root: string; bookId: string; bookDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "inkos-cli-postprod-"));
  tempDirs.push(root);
  const bookId = "demo-book";
  const bookDir = new StateManager(root).bookDir(bookId);
  await mkdir(join(bookDir, "chapters"), { recursive: true });
  await mkdir(join(bookDir, "story", "roles", "主要角色"), { recursive: true });
  await mkdir(join(bookDir, "story", "outline"), { recursive: true });
  await writeFile(join(root, "inkos.json"), JSON.stringify({ name: "demo", version: "0.1.0" }), "utf-8");
  await saveWorkManifest(root, createWorkManifest({ id: bookId, title: "Demo", profileId: "longform-novel", language: "zh" }));
  await writeFile(
    join(bookDir, "chapters", "0001_开篇.md"),
    "# 第1章 开篇\n\n他在龙城开了第一家工作室，空气仿佛凝固。\n",
    "utf-8",
  );
  await writeFile(
    join(bookDir, "chapters", "index.json"),
    JSON.stringify([{ number: 1, title: "开篇", wordCount: 20, status: "draft" }]),
    "utf-8",
  );
  await writeFile(
    join(bookDir, "story", "roles", "主要角色", "甲.md"),
    "## 性格\n冷静理智、善于谈判、凡事讲逻辑\n## 说话方式\n简短直接\n",
    "utf-8",
  );
  await writeFile(
    join(bookDir, "story", "roles", "主要角色", "乙.md"),
    "## 性格\n冷静理智、善于谈判、凡事讲逻辑\n## 说话方式\n简短直接\n",
    "utf-8",
  );
  return { root, bookId, bookDir };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("patch and polish CLI integration", () => {
  it("registers patch and polish commands (including polish repetitions) on createProgram()", () => {
    const program = createProgram();
    const names = program.commands.map((c) => c.name());
    expect(names).toContain("patch");
    expect(names).toContain("polish");

    const polish = program.commands.find((c) => c.name() === "polish");
    const polishSubcommands = polish?.commands.map((c) => c.name()) ?? [];
    expect(polishSubcommands).toContain("audit");
    expect(polishSubcommands).toContain("repetitions");
    expect(polishSubcommands).toContain("cast");
    expect(polishSubcommands).toContain("calibrate");
    expect(polishSubcommands).toContain("compare");

    const repCmd = polish?.commands.find((c) => c.name() === "repetitions");
    const optionFlags = repCmd?.options.map((o) => o.long) ?? [];
    expect(optionFlags).toEqual(
      expect.arrayContaining(["--chapters", "--tic-threshold", "--min-chapters", "--json"]),
    );
  });

  it("executes repetitions scan and multi-chapter audit via executeExplicitCapabilityTool with role-name exclusion", async () => {
    const { root, bookId, bookDir } = await makeTempProject();

    await writeFile(
      join(bookDir, "story", "roles", "主要角色", "林知微.md"),
      "# 林知微\n\n## 性格\n务实果断\n",
      "utf-8",
    );
    await writeFile(
      join(bookDir, "chapters", "0001_开篇.md"),
      [
        "# 第1章 开篇",
        "",
        "【系统提示：街角霓虹灯闪烁不停】",
        "林知微推开玻璃门，窗外飘着细密的冷雨。",
        "屋里瞬间安静得落针可闻。",
        "他看了一眼名单，扫了一眼门口，瞥了一眼手表，瞄了一眼楼下，又看了一眼窗台，再扫了一眼桌面。",
      ].join("\n"),
      "utf-8",
    );
    await writeFile(
      join(bookDir, "chapters", "0002_推进.md"),
      [
        "# 第2章 推进",
        "",
        "【系统提示：街角霓虹灯闪烁不停】",
        "林知微推开玻璃门，把文件摊在会议桌上。",
        "屋里瞬间安静得落针可闻。",
        "她停了一秒，看了两秒，沉默了三秒。",
      ].join("\n"),
      "utf-8",
    );

    const repRes = await executeExplicitCapabilityTool({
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
        chapters: [1, 2],
        intraChapterTicThreshold: 6,
        minClauseChapters: 2,
      },
    });
    const repData = repRes.data as {
      kind: string;
      chapterCount: number;
      hotspotChapters: Array<{ chapterNumber: number }>;
      repeatedClauses: Array<{ clause: string; chapterCount: number }>;
    };
    expect(repData.kind).toBe("corpus_repetitions");
    expect(repData.chapterCount).toBe(2);
    expect(repData.hotspotChapters.map((h) => h.chapterNumber)).toEqual([1]);
    expect(repData.repeatedClauses.map((c) => c.clause)).toContain("屋里瞬间安静得落针可闻");
    expect(repData.repeatedClauses.map((c) => c.clause)).not.toContain("林知微推开玻璃门");
    expect(repData.repeatedClauses.map((c) => c.clause)).not.toContain("街角霓虹灯闪烁不停");
    expect(repRes.content).toContain("Ch.1");
    expect(repRes.content).toContain("屋里瞬间安静得落针可闻");

    const multiAudit = await executeExplicitCapabilityTool({
      projectRoot: root,
      binding: {
        capabilityId: "longform",
        actionId: "post_production_inspect",
        profileId: "longform-novel",
        risk: "read",
      },
      tool: createPostProdAuditTool(root, bookId),
      workId: bookId,
      parameters: { bookId, action: "audit", chapters: [1, 2] },
    });
    const auditData = multiAudit.data as {
      auditedCount: number;
      repetitions?: {
        chapterCount: number;
        hotspotChapters: Array<{ chapterNumber: number }>;
        repeatedClauses: Array<{ clause: string }>;
      };
    };
    expect(auditData.auditedCount).toBe(2);
    expect(auditData.repetitions?.chapterCount).toBe(2);
    expect(auditData.repetitions?.hotspotChapters.map((h) => h.chapterNumber)).toEqual([1]);
    expect(auditData.repetitions?.repeatedClauses.map((c) => c.clause)).toContain("屋里瞬间安静得落针可闻");
    expect(multiAudit.content).toContain("Repetitions:");
  });

  it("executes patch, guidance, audit, cast, and compare tools via executeExplicitCapabilityTool", async () => {
    const { root, bookId, bookDir } = await makeTempProject();

    const patchRes = await executeExplicitCapabilityTool({
      projectRoot: root,
      binding: {
        capabilityId: "longform",
        actionId: "apply_chapter_patch_ticket",
        profileId: "longform-novel",
        risk: "recoverable-write",
      },
      tool: createApplyPatchTicketTool(root, bookId),
      workId: bookId,
      parameters: {
        bookId,
        ticketId: "cli-t1",
        chapterNumber: 1,
        replacements: [{ find: "空气仿佛凝固", replace: "屋里安静下来" }],
      },
    });
    expect((patchRes.data as { status: string }).status).toBe("applied");

    const guidanceRes = await executeExplicitCapabilityTool({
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
        id: "g-1",
        text: "保持口语简洁",
        chapterNumber: 1,
        expiresAfterChapters: 10,
      },
    });
    expect((guidanceRes.data as { entry: { id: string } }).entry.id).toBe("g-1");

    const auditRes = await executeExplicitCapabilityTool({
      projectRoot: root,
      binding: {
        capabilityId: "longform",
        actionId: "post_production_inspect",
        profileId: "longform-novel",
        risk: "read",
      },
      tool: createPostProdAuditTool(root, bookId),
      workId: bookId,
      parameters: { bookId, action: "audit" },
    });
    expect((auditRes.data as { auditedCount: number; hygieneIssueCount: number }).auditedCount).toBe(1);
    expect((auditRes.data as { hygieneIssueCount: number }).hygieneIssueCount).toBe(0);

    const castRes = await executeExplicitCapabilityTool({
      projectRoot: root,
      binding: {
        capabilityId: "longform",
        actionId: "post_production_inspect",
        profileId: "longform-novel",
        risk: "read",
      },
      tool: createPostProdAuditTool(root, bookId),
      workId: bookId,
      parameters: { bookId, action: "cast" },
    });
    expect((castRes.data as { collisions: unknown[] }).collisions.length).toBeGreaterThan(0);

    const compareOut = join(bookDir, "story", "compare.html");
    const compareRes = await executeExplicitCapabilityTool({
      projectRoot: root,
      binding: {
        capabilityId: "longform",
        actionId: "post_production_inspect",
        profileId: "longform-novel",
        risk: "recoverable-write",
      },
      tool: createPostProdAuditTool(root, bookId),
      workId: bookId,
      parameters: { bookId, action: "compare", outputHtmlPath: compareOut },
    });
    expect((compareRes.data as { chapterCount: number }).chapterCount).toBe(1);
    const html = await readFile(compareOut, "utf-8");
    expect(html).toContain("空气仿佛凝固");
    expect(html).toContain("屋里安静下来");
  });
});
