#!/usr/bin/env node
/**
 * 写作侧区间弧光体检快捷脚本（调用 information-evaluation `arc` 命令并同步写前纠偏单）
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getLatestChapterNumber, resolveBookEvalProfile, runEvalArc } from "./eval-bridge.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = {
    dir: resolve(REPO_ROOT, "novels"),
    book: undefined,
    to: undefined,
    window: 6,
    l1Only: false,
    evalDir: undefined,
    model: undefined,
    provider: undefined,
    profile: undefined,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--dir") opts.dir = resolve(next());
    else if (arg === "--book") opts.book = next();
    else if (arg === "--to") opts.to = Number.parseInt(next(), 10);
    else if (arg === "--window") opts.window = Number.parseInt(next(), 10);
    else if (arg === "--l1-only") opts.l1Only = true;
    else if (arg === "--eval-dir") opts.evalDir = resolve(next());
    else if (arg === "--model" || arg === "--eval-model") opts.model = next();
    else if (arg === "--provider" || arg === "--eval-provider") opts.provider = next();
    else if (arg === "--profile") opts.profile = next();
    else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.book) {
    console.log(
      "用法: pnpm eval:arc --book <bookId> [--window 6] [--to <n>] [--model <slug>] [--provider agy|gemini] [--l1-only]",
    );
    process.exit(opts.help ? 0 : 1);
  }

  const latest = getLatestChapterNumber(opts.dir, opts.book);
  const toChapter = opts.to ?? (latest > 0 ? latest : undefined);
  const effectiveProfile = resolveBookEvalProfile(opts.dir, opts.book, opts.profile);
  console.log(
    `[eval:arc] 启动区间弧光体检: ${opts.book} | 截止第 ${toChapter ?? "最新"} 章 | 窗口=${opts.window} | 档位=${effectiveProfile ?? "auto"} | 模式=${opts.l1Only ? "l1-only" : "full"}`,
  );

  const arc = await runEvalArc({
    evalDir: opts.evalDir,
    novelsDir: opts.dir,
    bookId: opts.book,
    toChapter,
    window: opts.window,
    model: opts.model,
    provider: opts.provider,
    profile: effectiveProfile,
    l1Only: opts.l1Only,
  });

  console.log(
    JSON.stringify(
      {
        book: opts.book,
        runId: arc.runId,
        range: `${arc.result.fromChapter}-${arc.result.toChapter}`,
        overall: arc.result.audit?.scores?.overall ?? null,
        steeringBriefPath: arc.paths.arcSteeringBrief,
        cooldownMotifsPath: arc.paths.cooldownMotifsJson,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(`[eval:arc] 执行失败:\n${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
