#!/usr/bin/env node
/**
 * 全自动中文长篇连载闭环写作脚本
 *
 * 在 InkOS 原生 `write next` 基础上补齐「自动审稿门禁 → 自动返工重写 → 可选语义去 AI 味」闭环：
 *   1. 调用 `inkos write next --count 1 --json` 生成下一章并完成连续性/爽文审稿
 *   2. 检查审稿 observations，若存在实质质量/连续性/爽点问题（非 unavailable / execution），
 *      自动调用 `inkos revise <book> <chapter> --mode rewrite --json` 返工（最多 --max-revise 轮）
 *   3. 如开启 `--deslop`，再执行一次 `inkos revise <book> <chapter> --mode anti-detect --json`
 *   4. 循环推进至完成 `--count` 章
 */

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { appendDailyIdea } from "./idea.mjs";
import { syncAihotForBook } from "./aihot-scifi-sync.mjs";
import {
  buildEvalReviseBrief,
  buildPreWriteContext,
  buildWordLimitSlimBrief,
  findChapterFile,
  getLatestChapterNumber,
  isArcSteeringFresh,
  readSyncedArcEval,
  resolveBookEvalProfile,
  runEvalArc,
  runEvalChapter,
  runEvalCompare,
  shouldAllowPublishAfterEval,
} from "./eval-bridge.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const CLI_ENTRY = resolve(REPO_ROOT, "packages/cli/dist/index.js");

function parseArgs(argv) {
  const opts = {
    dir: resolve(REPO_ROOT, "novels"),
    book: undefined,
    count: 1,
    words: undefined,
    maxWords: undefined,
    maxRevise: 2,
    deslop: false,
    evalGate: false,
    evalArc: undefined, // 未显式指定时，开启 --eval 自动启用写前弧光纠偏
    arcEvery: 3,
    arcWindow: 6,
    arcModel: undefined,
    evalDir: undefined,
    evalModel: undefined,
    evalProvider: undefined,
    evalProfile: undefined,
    maxEvalRevise: 2,
    evalCompare: false,
    publish: false,
    cooldown: 5,
    service: undefined,
    model: undefined,
    context: undefined,
    idea: undefined,
    syncAihot: undefined, // 未显式指定时，按 book.json 的 dailyIdeaSource === "aihot" 自动启用
    aihotModel: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--dir") opts.dir = resolve(next());
    else if (arg === "--book") opts.book = next();
    else if (arg === "--count") opts.count = Number.parseInt(next(), 10);
    else if (arg === "--words") opts.words = Number.parseInt(next(), 10);
    else if (arg === "--max-words") opts.maxWords = Number.parseInt(next(), 10);
    else if (arg === "--max-revise") opts.maxRevise = Number.parseInt(next(), 10);
    else if (arg === "--deslop") opts.deslop = true;
    else if (arg === "--eval") opts.evalGate = true;
    else if (arg === "--eval-arc") opts.evalArc = true;
    else if (arg === "--no-eval-arc") opts.evalArc = false;
    else if (arg === "--arc-every") opts.arcEvery = Number.parseInt(next(), 10);
    else if (arg === "--arc-window") opts.arcWindow = Number.parseInt(next(), 10);
    else if (arg === "--arc-model") opts.arcModel = next();
    else if (arg === "--eval-dir") opts.evalDir = resolve(next());
    else if (arg === "--eval-model") opts.evalModel = next();
    else if (arg === "--eval-provider") opts.evalProvider = next();
    else if (arg === "--eval-profile" || arg === "--profile") opts.evalProfile = next();
    else if (arg === "--max-eval-revise") opts.maxEvalRevise = Number.parseInt(next(), 10);
    else if (arg === "--eval-compare") opts.evalCompare = true;
    else if (arg === "--publish") opts.publish = true;
    else if (arg === "--no-deslop") opts.deslop = false;
    else if (arg === "--cooldown") opts.cooldown = Number.parseInt(next(), 10);
    else if (arg === "--service") opts.service = next();
    else if (arg === "--model") opts.model = next();
    else if (arg === "--context") opts.context = next();
    else if (arg === "--idea") opts.idea = next();
    else if (arg === "--sync-aihot") opts.syncAihot = true;
    else if (arg === "--no-sync-aihot") opts.syncAihot = false;
    else if (arg === "--aihot-model") opts.aihotModel = next();
    else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

function printHelp() {
  console.log(`用法: node scripts/auto-shuangwen.mjs [选项]

选项:
  --dir <path>         InkOS 小说工作区目录（默认: ./novels）
  --book <book-id>     书籍 ID（目录下只有一本书时可省略）
  --count <n>          连续自动生成的章数（默认: 1）
  --words <n>          覆盖每章目标字数（例如: 3000）
  --max-words <n>      单章超长自动瘦身门禁（默认读取 book.json 中的 maxChapterLength）
  --max-revise <n>     每章审稿发现实质问题后的最大自动返工轮次（默认: 2，0=不自动返工）
  --eval               启用独立第三方评测 Harness（information-evaluation）门禁，未达 PASS 自动按改稿单返修并拦截发布（默认同步开启写前弧光纠偏）
  --eval-arc           显式开启写前区间弧光纠偏消费与定期自动刷新（--eval 默认自动开启）
  --no-eval-arc        关闭写前区间弧光纠偏消费与自动刷新
  --arc-every <n>      每多少章自动刷新一次区间弧光体检（默认: 3）
  --arc-window <n>     区间弧光体检窗口章数（默认: 6）
  --arc-model <slug>   覆盖区间弧光体检模型（默认沿用 --eval-model 或评测系统默认高配模型）
  --eval-dir <path>    评测 Harness 仓库路径（默认: ../information-evaluation）
  --eval-model <slug>  覆盖评测裁判模型（如: gemini-4-neon-medium）
  --eval-profile <id>  覆盖评测题材档位（默认读取 book.json 中的 evalProfile，未配置时自动识别）
  --max-eval-revise <n> 外部评测未通过时的最大自动返修轮次（默认: 2）
  --eval-compare       触发外部评测返修后，追加 AB/BA 正反双序盲评验证未退化
  --deslop             每章定稿前额外跑一轮 anti-detect 语义去 AI 味（默认关闭以省 token）
  --publish            按最终落盘的审稿结果同步章节到书站（默认关闭）
  --cooldown <sec>     章间冷却秒数（默认: 5）
  --service <id>       临时覆盖模型服务（如 google）
  --model <id>         临时覆盖模型（如 gemini-2.5-pro / gemini-3.1-pro-preview）
  --context <text>     本次批量写作的额外创作指导
  --idea <text>        记录一条当日灵感碎片到 story/daily_ideas.md，并作为本章最高优先级串联种子注入
  --sync-aihot         显式开启章前自动拉取 AIHOT 最新资讯增量写入 story/daily_ideas.md（dailyIdeaSource=aihot 的书籍默认自动开启）
  --no-sync-aihot      跳过章前 AIHOT 自动拉取
  --aihot-model <slug> 覆盖 AIHOT 脱敏提炼模型（默认沿用 --eval-model 或 gemini-4-neon-medium）
  -h, --help           显示帮助

示例:
  node scripts/auto-shuangwen.mjs --count 3 --max-revise 2 --deslop
  node scripts/auto-shuangwen.mjs --book da-jing-feng-yun --count 5 --model gemini-3.1-pro-preview
`);
}

function runInkOS(args, cwd) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf-8");
      stderr += text;
      process.stderr.write(text);
    });
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`inkos ${args.join(" ")} 退出码 ${code}\n${stdout || stderr}`));
        return;
      }
      const trimmed = stdout.trim();
      try {
        resolvePromise(JSON.parse(trimmed));
      } catch (error) {
        rejectPromise(new Error(`解析 InkOS JSON 输出失败: ${error}\n原始输出:\n${trimmed}`));
      }
    });
  });
}

function extractActionableIssues(observations) {
  if (!Array.isArray(observations)) return [];
  return observations.filter((obs) => {
    if (!obs || typeof obs !== "object") return false;
    if (obs.code === "review-unavailable" || obs.code === "upstream-revision") return false;
    if (obs.category === "execution") return false;
    if (obs.assessment === "resolved" || obs.assessment === "unavailable") return false;
    // InkOS 审稿里 assessment === "issue" 明确表示缺陷；若模型未标 assessment 但给了具体 code 与 summary，也视为可检视问题
    return obs.assessment === "issue" || (obs.assessment === undefined && obs.category !== "scope");
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function loadPublisherEnv(dir) {
  const envPath = join(dir, ".env");
  if (!existsSync(envPath)) return;
  const parsed = parseEnv(readFileSync(envPath, "utf8"));
  for (const key of ["PUBLISHER_URL", "PUBLISHER_TOKEN"]) {
    if (!process.env[key] && parsed[key]) process.env[key] = parsed[key];
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (!Number.isInteger(opts.count) || opts.count < 1) {
    throw new Error(`--count 必须是正整数，当前: ${opts.count}`);
  }
  if (!Number.isInteger(opts.maxRevise) || opts.maxRevise < 0) {
    throw new Error(`--max-revise 必须是非负整数，当前: ${opts.maxRevise}`);
  }

  const globalFlags = [];
  let publisher;
  if (opts.publish) {
    loadPublisherEnv(opts.dir);
    publisher = await import("./publisher.mjs");
    publisher.connection();
    if (!opts.book) {
      const ids = await publisher.bookIds(opts.dir);
      if (ids.length !== 1) throw new Error("请用 --book 指定要发布的书籍");
      opts.book = ids[0];
    }
  }
  if (opts.service) globalFlags.push("--service", opts.service);
  if (opts.model) globalFlags.push("--model", opts.model);

  let bookLengthConfig = {};
  if (opts.book) {
    const bookJsonPath = join(opts.dir, "works", opts.book, "source", "book.json");
    if (existsSync(bookJsonPath)) {
      try {
        bookLengthConfig = JSON.parse(readFileSync(bookJsonPath, "utf8"));
      } catch {
        bookLengthConfig = {};
      }
    }
  }
  const effectiveMaxWords = opts.maxWords ?? bookLengthConfig.maxChapterLength;
  const effectiveTargetWords = opts.words ?? bookLengthConfig.chapterWordCount ?? 2800;
  const effectiveEvalArc = opts.evalArc ?? opts.evalGate;
  const effectiveEvalProfile = resolveBookEvalProfile(opts.dir, opts.book, opts.evalProfile);
  const writingMode = bookLengthConfig.writingMode ?? "discovery";
  const dailyIdeaSource = bookLengthConfig.dailyIdeaSource ?? "manual";
  const effectiveSyncAihot = opts.syncAihot ?? (dailyIdeaSource === "aihot");

  if (opts.idea?.trim()) {
    if (!opts.book) throw new Error("使用 --idea 时请通过 --book 指定书籍 ID");
    const savedIdea = appendDailyIdea({
      novelsDir: opts.dir,
      bookId: opts.book,
      content: opts.idea.trim(),
      tag: "当章灵感",
    });
    console.log(`[auto-shuangwen] 已将当章灵感记入每日碎片池: ${savedIdea.entry.id} -> ${savedIdea.filePath}`);
    const ideaPrompt = `【当日新鲜灵感种子（${savedIdea.entry.id}，优先自然融入本章并与已有角色/伏笔串联）】\n${savedIdea.entry.content}`;
    opts.context = opts.context ? `${opts.context}\n\n${ideaPrompt}` : ideaPrompt;
  }

  console.log(`[auto-shuangwen] 工作区: ${opts.dir}`);
  console.log(
    `[auto-shuangwen] 目标连写: ${opts.count} 章 | 创作模式: ${writingMode} | 灵感来源: ${dailyIdeaSource}${effectiveSyncAihot ? "(章前自动同步AIHOT→daily_ideas.md)" : ""} | 最大自动返工: ${opts.maxRevise} 轮 | 超长瘦身门禁: ${effectiveMaxWords ? `${effectiveMaxWords} 字` : "关"} | 独立评测门禁: ${opts.evalGate ? `开(最多${opts.maxEvalRevise}轮, profile=${effectiveEvalProfile ?? "auto"})` : "关"} | 写前弧光纠偏: ${effectiveEvalArc ? `开(每${opts.arcEvery}章/窗${opts.arcWindow})` : "关"} | 自动去AI味: ${opts.deslop ? "开" : "关"}`,
  );

  for (let i = 1; i <= opts.count; i += 1) {
    console.log(`\n========== [${i}/${opts.count}] 开始生成下一章 ==========`);
    if (effectiveSyncAihot && opts.book) {
      console.log(`[auto-shuangwen] 章前拉取 AIHOT 最新 AI 资讯并增量更新 daily_ideas.md (book=${opts.book})...`);
      try {
        const syncRes = await syncAihotForBook({
          bookId: opts.book,
          novelsDir: opts.dir,
          model: opts.aihotModel ?? opts.evalModel ?? "gemini-4-neon-medium",
        });
        if (syncRes.status === "updated") {
          console.log(
            `[auto-shuangwen] AIHOT 已更新至 daily_ideas.md | 毫秒标签: ${syncRes.updatedAt} | 新增池条目: ${syncRes.addedIdeaIds.length} | hash=${syncRes.feedHash}`,
          );
        } else if (syncRes.status === "unchanged") {
          console.log(`[auto-shuangwen] AIHOT 内容较上次无变化 (hash=${syncRes.feedHash})，直接沿用现有 daily_ideas.md。`);
        } else {
          console.log(`[auto-shuangwen] AIHOT 巡检完成 (${syncRes.status})，继续基于现有 daily_ideas.md 创作。`);
        }
      } catch (aihotErr) {
        console.warn(
          `[auto-shuangwen] AIHOT 章前同步失败，降级沿用已有 daily_ideas.md: ${aihotErr instanceof Error ? aihotErr.message : String(aihotErr)}`,
        );
      }
    }
    const writeTmpDir = mkdtempSync(join(tmpdir(), "inkos-write-ctx-"));
    let chapters;
    try {
      let arcSteeringBrief;
      if (effectiveEvalArc && opts.book) {
        const latestBeforeWrite = getLatestChapterNumber(opts.dir, opts.book);
        if (latestBeforeWrite >= 3) {
          let arcEval = readSyncedArcEval(opts.dir, opts.book);
          const fresh = isArcSteeringFresh({
            arcEval,
            latestChapterNumber: latestBeforeWrite,
            maxAgeChapters: opts.arcEvery,
          });
          if (!fresh) {
            console.log(
              `[auto-shuangwen] 写前弧光纠偏单缺失或已过期（当前最新第 ${latestBeforeWrite} 章），自动执行 eval arc（window=${opts.arcWindow}）...`,
            );
            try {
              arcEval = await runEvalArc({
                evalDir: opts.evalDir,
                novelsDir: opts.dir,
                bookId: opts.book,
                toChapter: latestBeforeWrite,
                window: opts.arcWindow,
                model: opts.arcModel ?? opts.evalModel,
                provider: opts.evalProvider,
                profile: effectiveEvalProfile,
              });
              console.log(
                `[auto-shuangwen] 区间弧光体检完成 (${arcEval.runId}): 第 ${arcEval.result.fromChapter}–${arcEval.result.toChapter} 章 | 综合=${arcEval.result.audit?.scores?.overall ?? "-"} | 已同步 ${arcEval.paths.arcSteeringBrief}`,
              );
            } catch (arcErr) {
              console.warn(
                `[auto-shuangwen] 写前弧光体检刷新失败，降级沿用已有纠偏单（如有）: ${arcErr instanceof Error ? arcErr.message : String(arcErr)}`,
              );
            }
          } else {
            console.log(
              `[auto-shuangwen] 复用有效写前弧光纠偏单（基线第 ${arcEval.result?.fromChapter ?? "?"}–${arcEval.result?.toChapter ?? "?"} 章 -> ${arcEval.paths.arcSteeringBrief}）`,
            );
          }
          arcSteeringBrief = arcEval?.steeringBrief;
        }
      }

      const combinedContext = buildPreWriteContext({
        userContext: opts.context,
        arcSteeringBrief,
      });

      const writeArgs = [...globalFlags, "write", "next"];
      if (opts.book) writeArgs.push(opts.book);
      writeArgs.push("--count", "1", "--json");
      if (opts.words) writeArgs.push("--words", String(opts.words));
      if (combinedContext) {
        const ctxPath = join(writeTmpDir, "pre-write-context.md");
        writeFileSync(ctxPath, combinedContext, "utf8");
        writeArgs.push("--context-file", ctxPath);
      }

      chapters = await runInkOS(writeArgs, opts.dir);
    } finally {
      rmSync(writeTmpDir, { recursive: true, force: true });
    }
    const chapter = Array.isArray(chapters) ? chapters[0] : chapters;
    if (!chapter || !chapter.chapterNumber) {
      throw new Error(`未获得有效的章节返回结果: ${JSON.stringify(chapters)}`);
    }

    let finalReview = chapter.observations;
    let currentIssues = extractActionableIssues(finalReview);
    let currentWordCount = chapter.wordCount;
    console.log(
      `[第${chapter.chapterNumber}章] 《${chapter.title}》 初稿完成 | ${currentWordCount} 字 | 检出实质问题: ${currentIssues.length} 条`,
    );
    for (const issue of currentIssues) {
      console.log(`  - [${issue.code}] ${issue.summary}`);
    }

    // 自动审稿门禁 → 返工闭环
    for (let round = 1; round <= opts.maxRevise && currentIssues.length > 0; round += 1) {
      console.log(`[第${chapter.chapterNumber}章] 触发自动返工第 ${round}/${opts.maxRevise} 轮（mode: rewrite）...`);
      const reviseBrief = [
        "请严格修复以下审稿发现的实质问题，同时严格遵循本书 `book_rules.md` 与 `style_guide.md` 定义的题材质感、量化台账自洽、叙事节拍与章末牵引力：",
        ...currentIssues.map((it) => `- [${it.code}] ${it.summary}`),
      ].join("\n");

      const reviseArgs = [...globalFlags, "revise"];
      if (opts.book) reviseArgs.push(opts.book);
      reviseArgs.push(String(chapter.chapterNumber), "--mode", "rewrite", "--brief", reviseBrief, "--json");

      const revised = await runInkOS(reviseArgs, opts.dir);
      finalReview = revised.observations;
      currentIssues = extractActionableIssues(finalReview);
      currentWordCount = revised.wordCount;
      console.log(
        `[第${chapter.chapterNumber}章] 返工第 ${round} 轮结束 | changed=${revised.changed} | ${currentWordCount} 字 | 剩余实质问题: ${currentIssues.length} 条`,
      );
      for (const issue of currentIssues) {
        console.log(`  - [${issue.code}] ${issue.summary}`);
      }
      if (!revised.changed) break;
    }

    // 超长与通俗化自动瘦身门禁
    if (effectiveMaxWords && currentWordCount > effectiveMaxWords) {
      console.log(
        `[第${chapter.chapterNumber}章] 当前 ${currentWordCount} 字超过上限 ${effectiveMaxWords} 字，触发自动瘦身与通俗化精修（mode: polish）...`,
      );
      const slimBrief = [
        `本章当前 ${currentWordCount} 字，显著超出上限 ${effectiveMaxWords} 字。请在完整保留所有已定核心剧情事实、时间线、关键数值、人物立场与章末钩子的前提下，大幅瘦身精简至约 ${effectiveTargetWords} 字（严禁超过 ${effectiveMaxWords} 字）：`,
        "1. 删去重复复述前文背景的段落、流程化过渡废话和冗长内心独白；",
        "2. 砍掉大段对着屏幕念报表/念原理的解释腔或周报腔，把生僻专业术语改成贴合角色身份的大白话、具体利害后果或生活化细节；",
        "3. 强化人物动作神态与潜台词对话，保持紧实利落、贴合本书 `style_guide.md` 的阅读节奏。",
      ].join("\n");
      const slimArgs = [...globalFlags, "revise"];
      if (opts.book) slimArgs.push(opts.book);
      slimArgs.push(String(chapter.chapterNumber), "--mode", "polish", "--brief", slimBrief, "--json");

      const slimmed = await runInkOS(slimArgs, opts.dir);
      finalReview = slimmed.observations;
      currentIssues = extractActionableIssues(finalReview);
      currentWordCount = slimmed.wordCount;
      console.log(
        `[第${chapter.chapterNumber}章] 自动瘦身完成 | changed=${slimmed.changed} | ${currentWordCount} 字 | 剩余实质问题: ${currentIssues.length} 条`,
      );
      for (const issue of currentIssues) {
        console.log(`  - [${issue.code}] ${issue.summary}`);
      }
      if (currentIssues.length > 0 && opts.maxRevise > 0) {
        console.log(`[第${chapter.chapterNumber}章] 瘦身后复审检出问题，执行 1 轮收口修复（mode: spot-fix）...`);
        const postSlimBrief = [
          `请仅修复以下审稿发现的实质问题，并保持篇幅在 ${effectiveMaxWords} 字以内、语言通俗精炼：`,
          ...currentIssues.map((it) => `- [${it.code}] ${it.summary}`),
        ].join("\n");
        const postSlimArgs = [...globalFlags, "revise"];
        if (opts.book) postSlimArgs.push(opts.book);
        postSlimArgs.push(String(chapter.chapterNumber), "--mode", "spot-fix", "--brief", postSlimBrief, "--json");
        const fixed = await runInkOS(postSlimArgs, opts.dir);
        finalReview = fixed.observations;
        currentIssues = extractActionableIssues(finalReview);
        currentWordCount = fixed.wordCount;
        console.log(
          `[第${chapter.chapterNumber}章] 瘦身后修复结束 | changed=${fixed.changed} | ${currentWordCount} 字 | 剩余实质问题: ${currentIssues.length} 条`,
        );
      }
    }

    // 可选去 AI 味精修
    if (opts.deslop) {
      console.log(`[第${chapter.chapterNumber}章] 执行语义去 AI 味（mode: anti-detect）...`);
      const deslopArgs = [...globalFlags, "revise"];
      if (opts.book) deslopArgs.push(opts.book);
      deslopArgs.push(
        String(chapter.chapterNumber),
        "--mode",
        "anti-detect",
        "--brief",
        "清理总结腔、翻译腔、违和套话与高频 AI 腔，强化贴合本书 `style_guide.md` 的对话气口、画面细节与自然节奏，严禁改动剧情事实与数值。",
        "--json",
      );
      const deslopped = await runInkOS(deslopArgs, opts.dir);
      finalReview = deslopped.observations;
      currentIssues = extractActionableIssues(finalReview);
      currentWordCount = deslopped.wordCount;
      console.log(`[第${chapter.chapterNumber}章] 去 AI 味完成 | changed=${deslopped.changed} | ${currentWordCount} 字`);
    }

    if (!Array.isArray(finalReview) || finalReview.some(o => !o || o.code === "review-unavailable" || o.assessment === "unavailable" || o.category === "execution")) {
      console.warn(`[第${chapter.chapterNumber}章] 审稿不完整，需复审。`);
    } else if (currentIssues.length > 0) {
      console.warn(`[第${chapter.chapterNumber}章] 提示：达到返工上限后仍有 ${currentIssues.length} 条观察项，建议在 Studio 中抽查。`);
    } else {
      console.log(`[第${chapter.chapterNumber}章] 本轮无待返工项。`);
    }

    // 外部独立评测 Harness 门禁（Phase 1 内环闭环：未 PASS 自动按 .revise-brief.md 返修，仍不通过则硬熔断拦截发布）
    let evalBlockedPublish = false;
    if (opts.evalGate) {
      const targetBookId = opts.book;
      if (!targetBookId) {
        throw new Error("启用 --eval 门禁时请通过 --book 指定书籍 ID");
      }
      const evalTmpDir = mkdtempSync(join(tmpdir(), "inkos-auto-eval-"));
      try {
        const preEvalFile = findChapterFile(opts.dir, targetBookId, chapter.chapterNumber);
        const v1SnapshotPath = preEvalFile ? join(evalTmpDir, `v1_ch${chapter.chapterNumber}.md`) : undefined;
        if (preEvalFile && v1SnapshotPath) copyFileSync(preEvalFile, v1SnapshotPath);

        const formatEvalLine = (ev) => {
          const fresh = ev.result?.l2?.retention?.scores?.freshnessAndVariation;
          const retStr = fresh !== undefined
            ? `${ev.verdict.dimensions.retention ?? "-"}(新鲜度${fresh})`
            : `${ev.verdict.dimensions.retention ?? "-"}`;
          return `${ev.verdict.status} | 总分 ${ev.verdict.overallScore} | 追读 ${retStr} | 逻辑 ${ev.verdict.dimensions.logic ?? "-"} | 文采 ${ev.verdict.dimensions.prose ?? "-"} | L1 ${ev.verdict.dimensions.craftL1}`;
        };

        console.log(`[第${chapter.chapterNumber}章] 启动独立第三方评测门禁（information-evaluation）...`);
        let evalResult = await runEvalChapter({
          evalDir: opts.evalDir,
          novelsDir: opts.dir,
          bookId: targetBookId,
          chapterNumber: chapter.chapterNumber,
          model: opts.evalModel,
          provider: opts.evalProvider,
          profile: effectiveEvalProfile,
        });
        console.log(`[第${chapter.chapterNumber}章] 外部评测完成 (${evalResult.runId}): ${formatEvalLine(evalResult)}`);

        let evalRevised = false;
        for (let er = 1; er <= opts.maxEvalRevise && !shouldAllowPublishAfterEval(evalResult.verdict); er += 1) {
          console.log(
            `[第${chapter.chapterNumber}章] 外部评测未通过（${evalResult.verdict.status}），按改稿单触发第 ${er}/${opts.maxEvalRevise} 轮返修...`,
          );
          const evalBrief = buildEvalReviseBrief({
            reviseBriefMarkdown: evalResult.reviseBrief,
            targetWords: effectiveTargetWords,
            maxWords: effectiveMaxWords,
          });
          const evalRevArgs = [...globalFlags, "revise", targetBookId, String(chapter.chapterNumber), "--mode", "rewrite", "--brief", evalBrief, "--json"];
          const evalFixed = await runInkOS(evalRevArgs, opts.dir);
          evalRevised = evalRevised || Boolean(evalFixed.changed);
          finalReview = evalFixed.observations;
          currentIssues = extractActionableIssues(finalReview);
          currentWordCount = evalFixed.wordCount;
          console.log(
            `[第${chapter.chapterNumber}章] 外评返修第 ${er} 轮结束 | changed=${evalFixed.changed} | ${currentWordCount} 字 | 内部剩余问题: ${currentIssues.length} 条`,
          );

          if (currentIssues.length > 0 && opts.maxRevise > 0) {
            const spotArgs = [
              ...globalFlags,
              "revise",
              targetBookId,
              String(chapter.chapterNumber),
              "--mode",
              "spot-fix",
              "--brief",
              ["请仅修复以下内部审稿问题：", ...currentIssues.map((it) => `- [${it.code}] ${it.summary}`)].join("\n"),
              "--json",
            ];
            const spotFixed = await runInkOS(spotArgs, opts.dir);
            finalReview = spotFixed.observations;
            currentIssues = extractActionableIssues(finalReview);
            currentWordCount = spotFixed.wordCount;
          }

          if (effectiveMaxWords && currentWordCount > effectiveMaxWords) {
            console.log(
              `[第${chapter.chapterNumber}章] 外评返修后 ${currentWordCount} 字超出上限 ${effectiveMaxWords} 字，执行 1 轮紧凑瘦身（polish）...`,
            );
            const postEvalSlimBrief = buildWordLimitSlimBrief({
              currentWords: currentWordCount,
              targetWords: effectiveTargetWords,
              maxWords: effectiveMaxWords,
              reviseBriefMarkdown: evalResult.reviseBrief,
            });
            const slimFixed = await runInkOS(
              [...globalFlags, "revise", targetBookId, String(chapter.chapterNumber), "--mode", "polish", "--brief", postEvalSlimBrief, "--json"],
              opts.dir,
            );
            finalReview = slimFixed.observations;
            currentIssues = extractActionableIssues(finalReview);
            currentWordCount = slimFixed.wordCount;
          }

          evalResult = await runEvalChapter({
            evalDir: opts.evalDir,
            novelsDir: opts.dir,
            bookId: targetBookId,
            chapterNumber: chapter.chapterNumber,
            model: opts.evalModel,
            provider: opts.evalProvider,
            profile: effectiveEvalProfile,
          });
          console.log(`[第${chapter.chapterNumber}章] 外评复检结果 (${evalResult.runId}): ${formatEvalLine(evalResult)}`);
        }

        let compareOutcome;
        if (opts.evalCompare && evalRevised && v1SnapshotPath) {
          const postEvalFile = findChapterFile(opts.dir, targetBookId, chapter.chapterNumber);
          if (postEvalFile) {
            compareOutcome = await runEvalCompare({
              evalDir: opts.evalDir,
              novelsDir: opts.dir,
              bookId: targetBookId,
              chapterNumber: chapter.chapterNumber,
              v1Path: v1SnapshotPath,
              v2Path: postEvalFile,
              genre: bookLengthConfig.genre,
              model: opts.evalModel,
              provider: opts.evalProvider,
              profile: effectiveEvalProfile,
            });
            console.log(
              `[第${chapter.chapterNumber}章] AB/BA 双盲对比: winner=${compareOutcome.result.finalWinner} | 正反一致=${compareOutcome.result.consistentAcrossOrders} | 退化判定=${compareOutcome.regressed ? "是(警告)" : "否"} | 报告: ${compareOutcome.paths.compareMd}`,
            );
          }
        }

        if (!shouldAllowPublishAfterEval(evalResult.verdict, compareOutcome)) {
          evalBlockedPublish = true;
          process.exitCode = 2;
          if (compareOutcome?.regressed) {
            console.error(
              `[第${chapter.chapterNumber}章] 外部评测防退化熔断：AB/BA 双盲对比判定改稿后反不如原稿（winner=${compareOutcome.result.finalWinner}），已拦截自动发布。请核对对比报告: ${compareOutcome.paths.compareMd}`,
            );
          } else {
            console.error(
              `[第${chapter.chapterNumber}章] 外部评测门禁熔断：达到返修上限后仍为 ${evalResult.verdict.status} (${evalResult.verdict.overallScore})，已拦截自动发布。请查阅改稿单: ${evalResult.paths.reviseBrief}`,
            );
          }
        }
      } finally {
        rmSync(evalTmpDir, { recursive: true, force: true });
      }
    }

    if (publisher && !evalBlockedPublish) {
      try {
        const result = await publisher.syncBook(opts.dir, opts.book, {chapter: chapter.chapterNumber});
        console.log("[publisher]", JSON.stringify(result));
        if (result.blocked.length) process.exitCode = 2;
      } catch (error) {
        console.error("[publisher] 未同步，请检查后重试：", error.message);
        process.exitCode = 1;
      }
    }

    if (i < opts.count && opts.cooldown > 0) {
      console.log(`[auto-shuangwen] 冷却 ${opts.cooldown} 秒后继续下一章...`);
      await sleep(opts.cooldown * 1000);
    }
  }

  console.log("\n[auto-shuangwen] 全部目标章节生成完成。");
}

main().catch((error) => {
  console.error(`[auto-shuangwen] 执行失败:\n${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
