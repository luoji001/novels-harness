import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getPlannerMemoSystemPrompt } from "../agents/planner-prompts.js";
import { buildWriterSystemPrompt } from "../agents/writer-prompts.js";
import { BookConfigSchema, DEFAULT_WRITING_MODE } from "../models/book.js";
import { BookRulesSchema } from "../models/book-rules.js";
import { StateManager } from "../state/manager.js";
import { loadPlanningSeedMaterials } from "../utils/planning-materials.js";

describe("multi-genre book config and book rules decoupling", () => {
  it("accepts optional evalProfile on BookConfigSchema while preserving backwards compatibility", () => {
    const base = {
      id: "workplace-1",
      title: "工位之外",
      platform: "tomato",
      genre: "现实职场生存",
      status: "active" as const,
      targetChapters: 80,
      chapterWordCount: 2800,
      language: "zh" as const,
      createdAt: "2026-12-28T07:00:00.000Z",
      updatedAt: "2026-12-28T07:00:00.000Z",
    };
    expect(BookConfigSchema.parse(base).evalProfile).toBeUndefined();
    expect(BookConfigSchema.parse({ ...base, evalProfile: "workplace-survival" }).evalProfile).toBe(
      "workplace-survival",
    );
  });

  it("accepts optional forbiddenTerms on BookRulesSchema and injects them into Writer system prompt", () => {
    const book = BookConfigSchema.parse({
      id: "workplace-1",
      title: "工位之外",
      platform: "tomato",
      genre: "现实职场生存",
      evalProfile: "workplace-survival",
      status: "active",
      targetChapters: 80,
      chapterWordCount: 2800,
      language: "zh",
      createdAt: "2026-12-28T07:00:00.000Z",
      updatedAt: "2026-12-28T07:00:00.000Z",
    });

    const rulesWithout = BookRulesSchema.parse({
      version: "2",
      prohibitions: ["严禁悬浮打脸"],
      enableFullCastTracking: true,
      allowedDeviations: [],
    });
    const promptWithout = buildWriterSystemPrompt(book, rulesWithout, "规则正文", "文风指南");
    expect(promptWithout).not.toContain("本书显式禁用词");

    const rulesWith = BookRulesSchema.parse({
      version: "2",
      prohibitions: ["严禁悬浮打脸"],
      forbiddenTerms: ["飞书", "钉钉"],
      enableFullCastTracking: true,
      allowedDeviations: [],
    });
    const promptWith = buildWriterSystemPrompt(book, rulesWith, "规则正文", "文风指南");
    expect(promptWith).toContain("本书显式禁用词");
    expect(promptWith).toContain("飞书、钉钉");
  });

  it("defaults to discovery writingMode across prompts, provisions daily_ideas.md with date tag, and supports explicit outline opt-in", async () => {
    expect(DEFAULT_WRITING_MODE).toBe("discovery");

    const defaultBook = BookConfigSchema.parse({
      id: "jiangbei",
      title: "江北法则",
      platform: "tomato",
      genre: "现实职场生存",
      evalProfile: "workplace-survival",
      status: "active",
      targetChapters: 100,
      chapterWordCount: 2800,
      language: "zh",
      createdAt: "2026-12-28T07:00:00.000Z",
      updatedAt: "2026-12-28T07:00:00.000Z",
    });
    const outlineBook = BookConfigSchema.parse({
      ...defaultBook,
      writingMode: "outline",
      dailyIdeaSource: "aihot",
    });
    expect(outlineBook.writingMode).toBe("outline");
    expect(outlineBook.dailyIdeaSource).toBe("aihot");

    // Default prompts use discovery; explicit "outline" opts out
    const plannerDefault = getPlannerMemoSystemPrompt("zh");
    const plannerOutline = getPlannerMemoSystemPrompt("zh", "outline");
    expect(plannerDefault).toContain("每日灵感串联模式（discovery）");
    expect(plannerDefault).toContain("story/daily_ideas.md");
    expect(plannerOutline).not.toContain("daily_ideas.md");

    const writerDefault = buildWriterSystemPrompt(defaultBook, null, "规则正文", "文风指南");
    const writerOutline = buildWriterSystemPrompt(outlineBook, null, "规则正文", "文风指南");
    expect(writerDefault).toContain("每日灵感串联（discovery）");
    expect(writerDefault).toContain("story/daily_ideas.md");
    expect(writerOutline).not.toContain("每日灵感串联（discovery）");

    // ensureControlDocumentsAt auto-provisions story/daily_ideas.md with built-in millisecond date tag
    const root = mkdtempSync(join(tmpdir(), "inkos-discovery-seed-"));
    try {
      const state = new StateManager(root);
      await state.ensureControlDocumentsAt(root, "zh");
      const dailyIdeasPath = join(root, "story", "daily_ideas.md");
      expect(existsSync(dailyIdeasPath)).toBe(true);
      const initialContent = readFileSync(dailyIdeasPath, "utf-8");
      expect(initialContent).toContain("最后更新：");
      expect(initialContent).toMatch(/<!-- DAILY_IDEAS_UPDATED: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} -->/);
      expect(initialContent).toContain("<!-- DAILY_IDEAS_JOURNAL_START -->");
      expect(initialContent).toMatch(/### \d{4}-\d{2}-\d{2}/);

      const touched = StateManager.touchDailyIdeasTimestamp(
        `${initialContent}\n- 今天的灵感更新`,
        new Date("2026-12-29T02:30:05.456Z"),
      );
      expect(touched).toContain("最后更新：`2026-12-29 10:30:05.456` <!-- DAILY_IDEAS_UPDATED: 2026-12-29 10:30:05.456 -->");
      expect(touched).toContain("- 今天的灵感更新");

      writeFileSync(dailyIdeasPath, "| idea-1 | 2026-12-28 | 待串联 | 测试 | - | 真实职场碎片 |");
      const seeds = await loadPlanningSeedMaterials({ bookDir: root, chapterNumber: 1 });
      expect(seeds.dailyIdeas).toContain("真实职场碎片");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
