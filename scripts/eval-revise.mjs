#!/usr/bin/env node
/**
 * 独立评测驱动的单章返修与 AB/BA 双盲验收脚本（Phase 1 内环工具）
 *
 * 读取 information-evaluation 同步到 `.inkos/evaluations/<bookId>/chapters/000N.revise-brief.md` 的改稿单，
 * 调用 `inkos revise` 定向返修 → 复跑独立评测循环直至 PASS（默认最多 2 轮）→
 * 用改稿前原稿（V1）与终稿（V2）跑 AB/BA 正反双序盲评防退化 → 可选过线后同步发布。
 */

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import {
  buildEvalReviseBrief,
  buildWordLimitSlimBrief,
  findChapterFile,
  findFirstPendingProjectionChapter,
  getLatestChapterNumber,
  readBookMeta,
  readSyncedChapterEval,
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
    chapter: undefined,
    mode: "rewrite",
    maxRounds: 2,
    skipInitialEval: false,
    compare: true,
    syncDownstream: false,
    refreshArc: false,
    arcWindow: 6,
    publish: false,
    evalDir: undefined,
    evalModel: undefined,
    evalProvider: undefined,
    evalProfile: undefined,
    extraBrief: undefined,
    service: undefined,
    model: undefined,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--dir") opts.dir = resolve(next());
    else if (arg === "--book") opts.book = next();
    else if (arg === "--chapter") opts.chapter = Number.parseInt(next(), 10);
    else if (arg === "--mode") opts.mode = next();
    else if (arg === "--max-rounds") opts.maxRounds = Number.parseInt(next(), 10);
    else if (arg === "--skip-initial-eval") opts.skipInitialEval = true;
    else if (arg === "--no-compare") opts.compare = false;
    else if (arg === "--compare") opts.compare = true;
    else if (arg === "--sync-downstream") opts.syncDownstream = true;
    else if (arg === "--refresh-arc") opts.refreshArc = true;
    else if (arg === "--arc-window") opts.arcWindow = Number.parseInt(next(), 10);
    else if (arg === "--publish") opts.publish = true;
    else if (arg === "--eval-dir") opts.evalDir = resolve(next());
    else if (arg === "--eval-model") opts.evalModel = next();
    else if (arg === "--eval-provider") opts.evalProvider = next();
    else if (arg === "--eval-profile" || arg === "--profile") opts.evalProfile = next();
    else if (arg === "--extra-brief") opts.extraBrief = next();
    else if (arg === "--service") opts.service = next();
    else if (arg === "--model") opts.model = next();
    else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

function loadPublisherEnv(dir) {
  const envPath = join(dir, ".env");
  if (!existsSync(envPath)) return;
  const parsed = parseEnv(readFileSync(envPath, "utf8"));
  for (const key of ["PUBLISHER_URL", "PUBLISHER_TOKEN"]) {
    if (!process.env[key] && parsed[key]) process.env[key] = parsed[key];
  }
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
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderr += text;
      process.stderr.write(text);
    });
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`inkos ${args.join(" ")} 退出码 ${code}\n${stdout || stderr}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout.trim()));
      } catch (error) {
        rejectPromise(new Error(`解析 InkOS JSON 失败: ${error}\n原始输出:\n${stdout}`));
      }
    });
  });
}

function extractActionableIssues(observations) {
  if (!Array.isArray(observations)) return [];
  return observations.filter((obs) => {
    if (!obs || typeof obs !== "object") return false;
    if (obs.code === "review-unavailable" || obs.code === "upstream-revision") return false;
    if (obs.category === "execution" || obs.assessment === "unavailable" || obs.assessment === "resolved") return false;
    return obs.assessment === "issue" || !obs.assessment;
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.book || !Number.isFinite(opts.chapter) || opts.chapter < 1) {
    console.log(
      "用法: node scripts/eval-revise.mjs --book <id> --chapter <n> [--skip-initial-eval] [--max-rounds 2] [--mode rewrite] [--eval-model <slug>] [--extra-brief <text>] [--sync-downstream] [--no-compare] [--publish]",
    );
    process.exit(opts.help ? 0 : 1);
  }

  const bookMeta = readBookMeta(opts.dir, opts.book);
  const effectiveEvalProfile = resolveBookEvalProfile(opts.dir, opts.book, opts.evalProfile);
  const origFile = findChapterFile(opts.dir, opts.book, opts.chapter);
  if (!origFile) {
    throw new Error(`未找到书籍 "${opts.book}" 第 ${opts.chapter} 章正文文件`);
  }

  const globalFlags = [];
  if (opts.service) globalFlags.push("--service", opts.service);
  if (opts.model) globalFlags.push("--model", opts.model);

  const tmpDir = mkdtempSync(join(tmpdir(), "inkos-eval-revise-"));
  const v1BackupPath = join(tmpDir, `v1_ch${opts.chapter}.md`);
  copyFileSync(origFile, v1BackupPath);

  try {
    let currentEval;
    if (opts.skipInitialEval) {
      const existing = readSyncedChapterEval(opts.dir, opts.book, opts.chapter);
      if (!existing || !existing.reviseBrief.trim()) {
        throw new Error("指定了 --skip-initial-eval，但未找到已同步的评测结果或 .revise-brief.md");
      }
      currentEval = {
        runId: existing.result.runId,
        verdict: existing.verdict,
        reviseBrief: existing.reviseBrief,
        paths: existing.paths,
      };
      console.log(
        `[eval-revise] 复用已有评测 (${currentEval.runId}): 第${opts.chapter}章 ${currentEval.verdict.status} | 总分 ${currentEval.verdict.overallScore}`,
      );
    } else {
      console.log(`[eval-revise] 执行初始独立评测: ${opts.book} 第${opts.chapter}章...`);
      currentEval = await runEvalChapter({
        evalDir: opts.evalDir,
        novelsDir: opts.dir,
        bookId: opts.book,
        chapterNumber: opts.chapter,
        model: opts.evalModel,
        provider: opts.evalProvider,
        profile: effectiveEvalProfile,
      });
      console.log(
        `[eval-revise] 初始评测完成 (${currentEval.runId}): ${currentEval.verdict.status} | 总分 ${currentEval.verdict.overallScore}`,
      );
    }

    let revisedAny = false;
    for (let round = 1; round <= opts.maxRounds && !shouldAllowPublishAfterEval(currentEval.verdict); round += 1) {
      const pendingUpstream = findFirstPendingProjectionChapter(opts.dir, opts.book, opts.chapter);
      if (pendingUpstream !== undefined) {
        console.log(
          `\n[eval-revise] 检测到前置第 ${pendingUpstream} 章存在未同步状态投影，先执行 inkos write sync 补齐状态链...`,
        );
        await runInkOS([...globalFlags, "write", "sync", opts.book, String(pendingUpstream), "--json"], opts.dir);
        console.log(`[eval-revise] 前置状态链重放完成（起点第 ${pendingUpstream} 章）。`);
      }

      console.log(
        `\n[eval-revise] 第 ${round}/${opts.maxRounds} 轮按改稿单返修（${currentEval.verdict.status} ${currentEval.verdict.overallScore}）...`,
      );
      const briefText = buildEvalReviseBrief({
        reviseBriefMarkdown: currentEval.reviseBrief,
        extraGuidance: opts.extraBrief,
        targetWords: bookMeta.chapterWordCount,
        maxWords: bookMeta.maxChapterLength,
      });

      const revised = await runInkOS(
        [
          ...globalFlags,
          "revise",
          opts.book,
          String(opts.chapter),
          "--mode",
          opts.mode,
          "--brief",
          briefText,
          "--json",
        ],
        opts.dir,
      );
      revisedAny = revisedAny || Boolean(revised.changed);
      let currentWords = revised.wordCount;
      const internalIssues = extractActionableIssues(revised.observations);
      console.log(
        `[eval-revise] InkOS 返修完成 | changed=${revised.changed} | ${currentWords} 字 | 内部审稿剩余问题: ${internalIssues.length} 条`,
      );
      for (const issue of internalIssues) {
        console.log(`  - [内部:${issue.code}] ${issue.summary}`);
      }
      if (internalIssues.length > 0) {
        console.log(`[eval-revise] 内部连续性审稿检出问题，先执行 1 轮 spot-fix 修复...`);
        const fixBrief = [
          "请仅修复以下内部连续性审稿发现的实质问题，严禁破坏已完成的瘦身与通俗化成果：",
          ...internalIssues.map((it) => `- [${it.code}] ${it.summary}`),
        ].join("\n");
        const fixed = await runInkOS(
          [...globalFlags, "revise", opts.book, String(opts.chapter), "--mode", "spot-fix", "--brief", fixBrief, "--json"],
          opts.dir,
        );
        currentWords = fixed.wordCount;
        console.log(
          `[eval-revise] 内部修复结束 | changed=${fixed.changed} | ${currentWords} 字 | 内部剩余问题: ${extractActionableIssues(fixed.observations).length} 条`,
        );
      }

      if (bookMeta.maxChapterLength && currentWords > bookMeta.maxChapterLength) {
        console.log(
          `[eval-revise] 成稿 ${currentWords} 字超出本书上限 ${bookMeta.maxChapterLength} 字，执行 1 轮紧凑瘦身（polish）...`,
        );
        const slimBrief = buildWordLimitSlimBrief({
          currentWords,
          targetWords: bookMeta.chapterWordCount,
          maxWords: bookMeta.maxChapterLength,
          reviseBriefMarkdown: currentEval.reviseBrief,
        });
        const slimmed = await runInkOS(
          [...globalFlags, "revise", opts.book, String(opts.chapter), "--mode", "polish", "--brief", slimBrief, "--json"],
          opts.dir,
        );
        revisedAny = revisedAny || Boolean(slimmed.changed);
        currentWords = slimmed.wordCount;
        console.log(
          `[eval-revise] 瘦身结束 | changed=${slimmed.changed} | ${currentWords} 字 | 内部剩余问题: ${extractActionableIssues(slimmed.observations).length} 条`,
        );
      }

      console.log(`[eval-revise] 启动第 ${round} 轮独立复评...`);
      currentEval = await runEvalChapter({
        evalDir: opts.evalDir,
        novelsDir: opts.dir,
        bookId: opts.book,
        chapterNumber: opts.chapter,
        model: opts.evalModel,
        provider: opts.evalProvider,
        profile: effectiveEvalProfile,
      });
      const fresh = currentEval.result?.l2?.retention?.scores?.freshnessAndVariation;
      console.log(
        `[eval-revise] 独立复评结果 (${currentEval.runId}): ${currentEval.verdict.status} | 总分 ${currentEval.verdict.overallScore} | 追读 ${currentEval.verdict.dimensions.retention ?? "-"}${fresh !== undefined ? `(新鲜度${fresh})` : ""} | 逻辑 ${currentEval.verdict.dimensions.logic ?? "-"} | 文采 ${currentEval.verdict.dimensions.prose ?? "-"} | L1 ${currentEval.verdict.dimensions.craftL1}`,
      );
    }

    let compareSummary;
    let compareOutcome;
    if (opts.compare && revisedAny) {
      const latestFile = findChapterFile(opts.dir, opts.book, opts.chapter);
      if (latestFile) {
        console.log(`\n[eval-revise] 执行改稿前后 AB/BA 双盲对比（原稿 V1 vs 终稿 V2）...`);
        compareOutcome = await runEvalCompare({
          evalDir: opts.evalDir,
          novelsDir: opts.dir,
          bookId: opts.book,
          chapterNumber: opts.chapter,
          v1Path: v1BackupPath,
          v2Path: latestFile,
          genre: bookMeta.genre,
          model: opts.evalModel,
          provider: opts.evalProvider,
          profile: effectiveEvalProfile,
        });
        compareSummary = {
          finalWinner: compareOutcome.result.finalWinner,
          consistentAcrossOrders: compareOutcome.result.consistentAcrossOrders,
          regressed: compareOutcome.regressed,
          compareMd: compareOutcome.paths.compareMd,
        };
        console.log(
          `[eval-revise] 双盲对比完成: winner=${compareOutcome.result.finalWinner} | 正反一致=${compareOutcome.result.consistentAcrossOrders} | 退化判定=${compareOutcome.regressed ? "是(警告)" : "否"} | 报告: ${compareOutcome.paths.compareMd}`,
        );
      }
    }

    const passed = shouldAllowPublishAfterEval(currentEval.verdict, compareOutcome);
    if (!passed) {
      if (compareOutcome?.regressed) {
        console.error(
          `[eval-revise] 防退化拦截：AB/BA 双盲对比判定第 ${opts.chapter} 章改稿后反不如原稿（winner=${compareOutcome.result.finalWinner}），详见 ${compareOutcome.paths.compareMd}`,
        );
      } else {
        console.error(
          `[eval-revise] 硬门禁拦截：第 ${opts.chapter} 章达到最大返修轮次后仍为 ${currentEval.verdict.status} (${currentEval.verdict.overallScore})，详见 ${currentEval.paths.reviseBrief}`,
        );
      }
      process.exitCode = 2;
      return;
    }

    const latestChapter = getLatestChapterNumber(opts.dir, opts.book);
    if (opts.syncDownstream && revisedAny && opts.chapter < latestChapter) {
      console.log(
        `\n[eval-revise] 已启用 --sync-downstream，同步重建第 ${opts.chapter} 至 ${latestChapter} 章下游状态投影...`,
      );
      await runInkOS([...globalFlags, "write", "sync", opts.book, String(opts.chapter), "--json"], opts.dir);
      console.log(`[eval-revise] 下游状态投影同步完成。`);
    }

    if (opts.refreshArc && latestChapter >= 3) {
      console.log(`\n[eval-revise] 已启用 --refresh-arc，刷新区间弧光体检与写前纠偏单（最新第 ${latestChapter} 章）...`);
      const arc = await runEvalArc({
        evalDir: opts.evalDir,
        novelsDir: opts.dir,
        bookId: opts.book,
        toChapter: latestChapter,
        window: opts.arcWindow,
        model: opts.evalModel,
        provider: opts.evalProvider,
        profile: effectiveEvalProfile,
      });
      console.log(
        `[eval-revise] 区间弧光体检已刷新 (${arc.runId}) -> ${arc.paths.arcSteeringBrief}`,
      );
    }

    if (opts.publish) {
      loadPublisherEnv(opts.dir);
      const publisher = await import("./publisher.mjs");
      publisher.connection();
      const pub = await publisher.syncBook(opts.dir, opts.book, { chapter: opts.chapter });
      console.log("[publisher]", JSON.stringify(pub));
      if (pub.blocked.length) process.exitCode = 2;
    }

    console.log(
      JSON.stringify(
        {
          book: opts.book,
          chapter: opts.chapter,
          status: currentEval.verdict.status,
          overallScore: currentEval.verdict.overallScore,
          dimensions: currentEval.verdict.dimensions,
          runId: currentEval.runId,
          compare: compareSummary ?? null,
        },
        null,
        2,
      ),
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`[eval-revise] 执行失败:\n${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
