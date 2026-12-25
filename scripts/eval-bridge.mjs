import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

export function resolveEvalRepoDir(explicitDir) {
  const candidate = explicitDir
    ? resolve(explicitDir)
    : process.env.EVAL_REPO_DIR?.trim()
      ? resolve(process.env.EVAL_REPO_DIR.trim())
      : resolve(REPO_ROOT, "../information-evaluation");
  return candidate;
}

export function resolveEvalCliEntry(explicitDir) {
  const evalDir = resolveEvalRepoDir(explicitDir);
  const entry = join(evalDir, "dist", "cli.js");
  if (!existsSync(entry)) {
    throw new Error(
      `未找到评测 Harness 可执行入口: ${entry}（请先在 ${evalDir} 执行 pnpm build，或通过 --eval-dir / EVAL_REPO_DIR 指定路径）`,
    );
  }
  return { evalDir, entry };
}

export function padChapter(chapterNumber) {
  return String(chapterNumber).padStart(4, "0");
}

export function evalArtifactPaths(novelsDir, bookId, chapterNumber) {
  const baseDir = join(resolve(novelsDir), ".inkos", "evaluations", bookId);
  const padded = padChapter(chapterNumber);
  return {
    baseDir,
    bookLatestJson: join(baseDir, "book-latest.json"),
    bookLatestMd: join(baseDir, "book-latest.md"),
    chapterJson: join(baseDir, "chapters", `${padded}.json`),
    chapterMd: join(baseDir, "chapters", `${padded}.md`),
    reviseBrief: join(baseDir, "chapters", `${padded}.revise-brief.md`),
    compareJson: join(baseDir, "comparisons", `${padded}-latest.json`),
    compareMd: join(baseDir, "comparisons", `${padded}-latest.md`),
  };
}

export function findChapterFile(novelsDir, bookId, chapterNumber) {
  const chaptersDir = join(resolve(novelsDir), "works", bookId, "source", "chapters");
  if (!existsSync(chaptersDir)) return undefined;
  const prefix = `${padChapter(chapterNumber)}_`;
  const match = readdirSync(chaptersDir).find((f) => f.startsWith(prefix) && f.endsWith(".md"));
  return match ? join(chaptersDir, match) : undefined;
}

export function readBookMeta(novelsDir, bookId) {
  const p = join(resolve(novelsDir), "works", bookId, "source", "book.json");
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

export function readChapterIndex(novelsDir, bookId) {
  const p = join(resolve(novelsDir), "works", bookId, "source", "chapters", "index.json");
  if (!existsSync(p)) return [];
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function getLatestChapterNumber(novelsDir, bookId) {
  const index = readChapterIndex(novelsDir, bookId);
  return index.reduce((max, ch) => (typeof ch?.number === "number" && ch.number > max ? ch.number : max), 0);
}

export function findFirstPendingProjectionChapter(novelsDir, bookId, beforeChapter = Number.POSITIVE_INFINITY) {
  const index = readChapterIndex(novelsDir, bookId)
    .filter((ch) => typeof ch?.number === "number" && ch.number < beforeChapter)
    .sort((a, b) => a.number - b.number);
  let lastApplied = Number.POSITIVE_INFINITY;
  const manifestPath = join(resolve(novelsDir), "works", bookId, "source", "story", "state", "manifest.json");
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (typeof manifest?.lastAppliedChapter === "number") lastApplied = manifest.lastAppliedChapter;
    } catch {
      // ignore malformed manifest; rely on index flags
    }
  }
  for (const ch of index) {
    if (ch.pendingStateProjection || ch.number > lastApplied) return ch.number;
  }
  return undefined;
}

export function buildWordLimitSlimBrief({
  currentWords,
  targetWords,
  maxWords,
  reviseBriefMarkdown = "",
}) {
  const target = targetWords ?? Math.max(2400, maxWords - 300);
  const redlineIdx = reviseBriefMarkdown.indexOf("## 四、改稿红线");
  const redlineEnd = redlineIdx >= 0 ? reviseBriefMarkdown.indexOf("\n## ", redlineIdx + 1) : -1;
  const redlineSection = redlineIdx >= 0
    ? (redlineEnd >= 0 ? reviseBriefMarkdown.slice(redlineIdx, redlineEnd) : reviseBriefMarkdown.slice(redlineIdx)).trim()
    : "";
  const parts = [
    `当前本章成稿仍有 ${currentWords} 字，超出本书上限 ${maxWords} 字。请在【不丢失任何已修复事实、不破坏跨章时间线与伏笔、不降低冲突与钩子力度】的前提下做紧凑瘦身，将正文精准压实至 ${target}–${maxWords} 字（严禁超过 ${maxWords} 字）。`,
    "瘦身手段：删去重复解释、慢动作过渡和多余技术修饰词，优先用短句、对话交锋与硬数字推进节奏。",
  ];
  if (redlineSection) {
    parts.push(`以下改稿红线亮点必须原味保留，严禁删除或磨平：\n${redlineSection}`);
  }
  return parts.join("\n\n");
}

export function readSyncedChapterEval(novelsDir, bookId, chapterNumber) {
  const paths = evalArtifactPaths(novelsDir, bookId, chapterNumber);
  if (!existsSync(paths.chapterJson)) return undefined;
  const result = JSON.parse(readFileSync(paths.chapterJson, "utf8"));
  const reviseBrief = existsSync(paths.reviseBrief)
    ? readFileSync(paths.reviseBrief, "utf8")
    : "";
  return { result, verdict: result.verdict, reviseBrief, paths };
}

export function classifyEvalExitCode(code) {
  if (code === 0) return { ok: true, status: "PASS" };
  if (code === 2) return { ok: true, status: "REVISE" };
  if (code === 3) return { ok: true, status: "REJECT" };
  return { ok: false, status: "ERROR" };
}

export function buildEvalReviseBrief({
  reviseBriefMarkdown,
  extraGuidance,
  targetWords,
  maxWords,
}) {
  const sections = [
    "以下是独立第三方评测 Harness 生成的改稿任务单。请逐条落实「最高优先级必改项」与「L1 硬门禁必须满足项」，同时**原味保留「改稿红线：必须原味保留的亮点」**，绝不磨平金句与高光动作，绝不破坏已确立的世界观命名、时间线和既有跨章事实：",
  ];
  if (targetWords || maxWords) {
    sections.push(
      `【硬性字数约束】请将本章最终成稿严格控制在 ${maxWords ? `不超过 ${maxWords} 字（目标约 ${targetWords ?? maxWords} 字）` : `约 ${targetWords} 字`}，通过砍掉冗余铺陈、学术黑话和重复列举实现紧凑爽快的手机端阅读节奏。`,
    );
  }
  if (extraGuidance?.trim()) {
    sections.push(`【跨章连续性与补充约束（必须严格遵守）】\n${extraGuidance.trim()}`);
  }
  sections.push(reviseBriefMarkdown.trim());
  return sections.join("\n\n");
}

function spawnNodeScript(entry, args, cwd) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [entry, ...args], {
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
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
  });
}

export async function runEvalChapter({
  evalDir,
  novelsDir,
  bookId,
  chapterNumber,
  model,
  provider,
  profile,
  l1Only = false,
}) {
  const { evalDir: resolvedEvalDir, entry } = resolveEvalCliEntry(evalDir);
  const args = [
    "chapter",
    "--inkos-dir", resolve(novelsDir),
    "--book", bookId,
    "--chapter", String(chapterNumber),
  ];
  if (model) args.push("--model", model);
  if (provider) args.push("--provider", provider);
  if (profile) args.push("--profile", profile);
  if (l1Only) args.push("--l1-only");

  const { code, stdout, stderr } = await spawnNodeScript(entry, args, resolvedEvalDir);
  const classified = classifyEvalExitCode(code);
  if (!classified.ok) {
    throw new Error(`评测 Harness 执行失败 (exit=${code}):\n${stderr || stdout}`);
  }

  const synced = readSyncedChapterEval(novelsDir, bookId, chapterNumber);
  if (!synced) {
    throw new Error(`评测完成 (exit=${code}) 但未找到同步落盘结果: ${evalArtifactPaths(novelsDir, bookId, chapterNumber).chapterJson}`);
  }

  return {
    exitCode: code,
    runId: synced.result.runId,
    verdict: synced.verdict,
    result: synced.result,
    reviseBrief: synced.reviseBrief,
    paths: synced.paths,
  };
}

export async function runEvalCompare({
  evalDir,
  novelsDir,
  bookId,
  chapterNumber,
  v1Path,
  v2Path,
  genre,
  model,
  provider,
  profile,
}) {
  const { evalDir: resolvedEvalDir, entry } = resolveEvalCliEntry(evalDir);
  const args = [
    "compare",
    "--inkos-dir", resolve(novelsDir),
    "--book", bookId,
    "--chapter", String(chapterNumber),
  ];
  if (v1Path && v2Path) {
    args.push("--v1", resolve(v1Path), "--v2", resolve(v2Path));
    if (genre) args.push("--genre", genre);
  }
  if (model) args.push("--model", model);
  if (provider) args.push("--provider", provider);
  if (profile) args.push("--profile", profile);

  const { code, stdout, stderr } = await spawnNodeScript(entry, args, resolvedEvalDir);
  if (code !== 0) {
    throw new Error(`AB/BA 双盲对比失败 (exit=${code}):\n${stderr || stdout}`);
  }

  const paths = evalArtifactPaths(novelsDir, bookId, chapterNumber);
  if (!existsSync(paths.compareJson)) {
    throw new Error(`双盲对比完成但未找到同步结果: ${paths.compareJson}`);
  }
  const result = JSON.parse(readFileSync(paths.compareJson, "utf8"));
  return { result, paths };
}

export function shouldAllowPublishAfterEval(verdict) {
  return Boolean(verdict && verdict.status === "PASS");
}
