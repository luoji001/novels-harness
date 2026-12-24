#!/usr/bin/env node
/**
 * 全自动历史架空爽文闭环写作脚本
 *
 * 在 InkOS 原生 `write next` 基础上补齐「自动审稿门禁 → 自动返工重写 → 可选语义去 AI 味」闭环：
 *   1. 调用 `inkos write next --count 1 --json` 生成下一章并完成连续性/爽文审稿
 *   2. 检查审稿 observations，若存在实质质量/连续性/爽点问题（非 unavailable / execution），
 *      自动调用 `inkos revise <book> <chapter> --mode rewrite --json` 返工（最多 --max-revise 轮）
 *   3. 如开启 `--deslop`，再执行一次 `inkos revise <book> <chapter> --mode anti-detect --json`
 *   4. 循环推进至完成 `--count` 章
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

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
    publish: false,
    cooldown: 5,
    service: undefined,
    model: undefined,
    context: undefined,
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
    else if (arg === "--publish") opts.publish = true;
    else if (arg === "--no-deslop") opts.deslop = false;
    else if (arg === "--cooldown") opts.cooldown = Number.parseInt(next(), 10);
    else if (arg === "--service") opts.service = next();
    else if (arg === "--model") opts.model = next();
    else if (arg === "--context") opts.context = next();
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
  --deslop             每章定稿前额外跑一轮 anti-detect 语义去 AI 味（默认关闭以省 token）
  --publish            按最终落盘的审稿结果同步章节到书站（默认关闭）
  --cooldown <sec>     章间冷却秒数（默认: 5）
  --service <id>       临时覆盖模型服务（如 google）
  --model <id>         临时覆盖模型（如 gemini-2.5-pro / gemini-3.1-pro-preview）
  --context <text>     本次批量写作的额外创作指导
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

  console.log(`[auto-shuangwen] 工作区: ${opts.dir}`);
  console.log(
    `[auto-shuangwen] 目标连写: ${opts.count} 章 | 最大自动返工: ${opts.maxRevise} 轮 | 超长瘦身门禁: ${effectiveMaxWords ? `${effectiveMaxWords} 字` : "关"} | 自动去AI味: ${opts.deslop ? "开" : "关"}`,
  );

  for (let i = 1; i <= opts.count; i += 1) {
    console.log(`\n========== [${i}/${opts.count}] 开始生成下一章 ==========`);
    const writeArgs = [...globalFlags, "write", "next"];
    if (opts.book) writeArgs.push(opts.book);
    writeArgs.push("--count", "1", "--json");
    if (opts.words) writeArgs.push("--words", String(opts.words));
    if (opts.context) writeArgs.push("--context", opts.context);

    const chapters = await runInkOS(writeArgs, opts.dir);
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
        "请严格修复以下审稿发现的实质问题，同时保持本书既定题材与世界观质感、数值前后一致、爽点兑现与章末钩子：",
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
        "2. 砍掉大段对着屏幕念报表/念技术原理的学术腔，把生僻专业术语改成普通读者一眼看懂的大白话、钱与时间对比或生动比喻；",
        "3. 强化短句快对话与人物动作神态，保持手机端短段落爽快阅读节奏。",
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
        "清理总结腔、翻译腔、违和套话与高频 AI 腔，强化贴合本书题材的对话气口和短句爽感节奏，严禁改动剧情事实与数值。",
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
    if (publisher) {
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
