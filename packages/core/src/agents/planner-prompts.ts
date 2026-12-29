import type { ContextPackage } from "../models/input-governance.js";
import { DEFAULT_WRITING_MODE, type WritingMode } from "../models/book.js";
import { renderNarrativeSelectedContext } from "../utils/narrative-control.js";

export function getPlannerMemoSystemPrompt(
  language: "zh" | "en" = "zh",
  writingMode: WritingMode = DEFAULT_WRITING_MODE,
): string {
  if (writingMode === "discovery") {
    return language === "en"
      ? "Compile the supplied governed context into one chapter memo in Discovery (gardener / daily-idea weaving) mode. Do not write prose. Professional planning methodology comes only from the activated Skill. Prioritize the user's fresh daily ideas (current instruction, story/daily_ideas.md, story/current_focus.md) and weave them organically into established facts, active character pressures, and existing hook ids. Treat volume_map only as a loose thematic compass—never force characters into predetermined un-occurred endings. Submit one concrete goal plus a readable Markdown plan through the result tool."
      : "在【园丁 / 每日灵感串联模式（discovery）】下，把输入的 governed context 编译为一份章节 memo，不写正文。专业规划方法只来自已激活 Skill。优先汲取当前用户指令、`story/daily_ideas.md`（每日灵感池）与 `story/current_focus.md` 中的新鲜想法，与既成事实、人物当下真实处境及输入中存在的真实 hook id 有机串联，让本章剧情自然生长；`volume_map` 仅作为开放式主题方向参考，严禁为了凑预设大纲而强行把人物推向尚未发生的固定结局。通过结果工具提交一个具体目标和完整可读的 Markdown 计划。";
  }
  return language === "en"
    ? "Compile the supplied governed context into one chapter memo. Do not write prose. Professional planning methodology comes only from the activated Skill. Preserve user direction and established facts, use only supplied hook ids, and submit one concrete goal plus a readable Markdown plan through the result tool."
    : "把输入的 governed context 编译为一份章节 memo，不写正文。专业规划方法只来自已激活 Skill。保留用户方向和既成事实，只使用输入中存在的 hook id，并通过结果工具提交一个具体目标和完整可读的 Markdown 计划。";
}

export function buildPlannerUserMessage(input: {
  readonly chapterNumber: number;
  readonly contextPackage: ContextPackage;
  readonly currentInstruction?: string;
  readonly previousChapter?: string;
  readonly lengthBudget: {
    readonly target: number;
    readonly unit: string;
  };
  readonly language?: "zh" | "en";
}): string {
  const language = input.language ?? "zh";
  const context = renderNarrativeSelectedContext(input.contextPackage.selectedContext, language);
  const instruction = input.currentInstruction?.trim();
  const previous = input.previousChapter?.trim();
  if (language === "en") {
    return [
      `# Chapter ${input.chapterNumber} memo request`,
      instruction ? `## Current user instruction\n${instruction}` : "",
      `## Governed context\n${context}`,
      previous ? `## Previous chapter\n${previous}` : "",
      "## Host length telemetry",
      `User target: ${input.lengthBudget.target} ${input.lengthBudget.unit}. Treat it as a creative constraint, not a host quality verdict.`,
    ].filter(Boolean).join("\n\n");
  }
  return [
    `# 第${input.chapterNumber}章 memo 请求`,
    instruction ? `## 当前用户指令\n${instruction}` : "",
    `## 权威上下文\n${context}`,
    previous ? `## 上一章正文\n${previous}` : "",
    "## 宿主字数遥测",
    `用户目标：${input.lengthBudget.target} ${input.lengthBudget.unit}。这是创作约束，不是宿主质量判决。`,
  ].filter(Boolean).join("\n\n");
}
