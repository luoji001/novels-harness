import { describe, expect, it } from "vitest";
import { buildWriterSystemPrompt } from "../agents/writer-prompts.js";
import { BookConfigSchema } from "../models/book.js";
import { BookRulesSchema } from "../models/book-rules.js";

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
});
