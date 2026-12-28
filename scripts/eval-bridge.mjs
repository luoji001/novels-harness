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

export function evalArcArtifactPaths(novelsDir, bookId) {
  const baseDir = join(resolve(novelsDir), ".inkos", "evaluations", bookId);
  return {
    baseDir,
    arcLatestJson: join(baseDir, "arc-latest.json"),
    arcLatestMd: join(baseDir, "arc-latest.md"),
    arcSteeringBrief: join(baseDir, "arc-steering-latest.md"),
    cooldownMotifsJson: join(baseDir, "cooldown-motifs.json"),
  };
}

export function evalArtifactPaths(novelsDir, bookId, chapterNumber) {
  const arcPaths = evalArcArtifactPaths(novelsDir, bookId);
  const { baseDir } = arcPaths;
  const padded = padChapter(chapterNumber);
  return {
    ...arcPaths,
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

export function resolveBookEvalProfile(novelsDir, bookId, explicitProfile) {
  if (explicitProfile && explicitProfile.trim() && explicitProfile.trim() !== "auto") {
    return explicitProfile.trim();
  }
  if (!bookId) return undefined;
  const meta = readBookMeta(novelsDir, bookId);
  const declared = typeof meta?.evalProfile === "string" ? meta.evalProfile.trim() : "";
  return declared && declared !== "auto" ? declared : undefined;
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
    `当前本章成稿仍有 ${currentWords} 字，超出本书上限 ${maxWords} 字。请在【不丢失任何已修复事实、不破坏跨章时间线与伏笔、不削弱冲突张力与章末牵引力】的前提下做紧凑瘦身，将正文精准压实至 ${target}–${maxWords} 字（严禁超过 ${maxWords} 字）。`,
    "瘦身手段：删去重复解释、慢动作过渡和冗余说明腔，保持贴合本书 `style_guide.md` 的动作细节、对话气口与叙事节奏。",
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

export function readSyncedArcEval(novelsDir, bookId) {
  const paths = evalArcArtifactPaths(novelsDir, bookId);
  const hasJson = existsSync(paths.arcLatestJson);
  const hasBrief = existsSync(paths.arcSteeringBrief);
  if (!hasJson && !hasBrief) return undefined;
  const result = hasJson ? JSON.parse(readFileSync(paths.arcLatestJson, "utf8")) : undefined;
  const steeringBrief = hasBrief ? readFileSync(paths.arcSteeringBrief, "utf8").trim() : (result?.steeringBrief ?? "");
  const cooldown = existsSync(paths.cooldownMotifsJson)
    ? JSON.parse(readFileSync(paths.cooldownMotifsJson, "utf8"))
    : undefined;
  return { result, steeringBrief, cooldown, paths };
}

/**
 * 判断已同步的区间弧光纠偏单对于当前准备写作的新章节（latestChapterNumber + 1）是否仍新鲜有效。
 * 例：toChapter=13, maxAgeChapters=3 时：
 *   - 写第14章(latest=13): age=0 < 3 -> fresh
 *   - 写第15章(latest=14): age=1 < 3 -> fresh
 *   - 写第16章(latest=15): age=2 < 3 -> fresh
 *   - 写第17章(latest=16): age=3 >= 3 -> stale（自动触发新一轮 eval arc）
 */
export function isArcSteeringFresh({ arcEval, latestChapterNumber, maxAgeChapters = 3, requireFullAudit = true }) {
  if (!arcEval || !arcEval.steeringBrief?.trim()) return false;
  if (requireFullAudit && arcEval.result?.mode === "l1-only") return false;
  const toChapter = arcEval.result?.toChapter ?? arcEval.cooldown?.toChapter;
  if (typeof toChapter !== "number" || toChapter <= 0) return false;
  if (latestChapterNumber < toChapter) return false;
  return latestChapterNumber - toChapter < Math.max(1, maxAgeChapters);
}

export function buildPreWriteContext({ userContext, arcSteeringBrief }) {
  const cleanUser = userContext?.trim() ?? "";
  const cleanArc = arcSteeringBrief?.trim() ?? "";
  if (!cleanUser && !cleanArc) return undefined;
  if (!cleanArc) return cleanUser;
  const sections = [];
  if (cleanUser) {
    sections.push(`【本轮作者最高优先级指导】\n${cleanUser}`);
  }
  sections.push(
    [
      "【独立评测 Harness 跨章弧光写前纠偏（规划与正文阶段请务必落实；与作者显式指导冲突时以作者指导为准）】",
      cleanArc,
    ].join("\n\n"),
  );
  return sections.join("\n\n---\n\n");
}

export function classifyEvalExitCode(code) {
  if (code === 0) return { ok: true, status: "PASS" };
  if (code === 2) return { ok: true, status: "REVISE" };
  if (code === 3) return { ok: true, status: "REJECT" };
  return { ok: false, status: "ERROR" };
}

export function classifyCompareExitCode(code) {
  if (code === 0) return { ok: true, regressed: false };
  if (code === 2) return { ok: true, regressed: true };
  return { ok: false, regressed: false };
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
      `【硬性字数约束】请将本章最终成稿严格控制在 ${maxWords ? `不超过 ${maxWords} 字（目标约 ${targetWords ?? maxWords} 字）` : `约 ${targetWords} 字`}，通过砍掉冗余铺陈、解释腔和重复列举实现紧实利落、贴合本书文风的阅读节奏。`,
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

export async function runEvalArc({
  evalDir,
  novelsDir,
  bookId,
  toChapter,
  window = 6,
  model,
  provider,
  profile,
  l1Only = false,
}) {
  const { evalDir: resolvedEvalDir, entry } = resolveEvalCliEntry(evalDir);
  const args = [
    "arc",
    "--inkos-dir", resolve(novelsDir),
    "--book", bookId,
    "--window", String(window),
  ];
  if (toChapter !== undefined) args.push("--to", String(toChapter));
  if (model) args.push("--model", model);
  if (provider) args.push("--provider", provider);
  if (profile) args.push("--profile", profile);
  if (l1Only) args.push("--l1-only");

  const { code, stdout, stderr } = await spawnNodeScript(entry, args, resolvedEvalDir);
  if (code !== 0) {
    throw new Error(`区间弧光体检执行失败 (exit=${code}):\n${stderr || stdout}`);
  }

  const synced = readSyncedArcEval(novelsDir, bookId);
  if (!synced || !synced.result) {
    throw new Error(`区间弧光体检完成但未找到同步落盘结果: ${evalArcArtifactPaths(novelsDir, bookId).arcLatestJson}`);
  }

  return {
    runId: synced.result.runId,
    result: synced.result,
    steeringBrief: synced.steeringBrief,
    cooldown: synced.cooldown,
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
  const classified = classifyCompareExitCode(code);
  if (!classified.ok) {
    throw new Error(`AB/BA 双盲对比失败 (exit=${code}):\n${stderr || stdout}`);
  }

  const paths = evalArtifactPaths(novelsDir, bookId, chapterNumber);
  if (!existsSync(paths.compareJson)) {
    throw new Error(`双盲对比完成但未找到同步结果: ${paths.compareJson}`);
  }
  const result = JSON.parse(readFileSync(paths.compareJson, "utf8"));
  const regressed = classified.regressed || (result.finalWinner === "V1" && result.consistentAcrossOrders === true);
  return { exitCode: code, regressed, result, paths };
}

export function shouldAllowPublishAfterEval(verdict, compareOutcome) {
  if (!verdict || verdict.status !== "PASS") return false;
  if (compareOutcome?.regressed) return false;
  return true;
}
