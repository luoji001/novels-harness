import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildEvalReviseBrief,
  buildPreWriteContext,
  buildWordLimitSlimBrief,
  classifyCompareExitCode,
  classifyEvalExitCode,
  evalArcArtifactPaths,
  evalArtifactPaths,
  findFirstPendingProjectionChapter,
  isArcSteeringFresh,
  readSyncedArcEval,
  resolveBookEvalProfile,
  shouldAllowPublishAfterEval,
} from "./eval-bridge.mjs";

test("classifyEvalExitCode maps PASS/REVISE/REJECT/ERROR accurately", () => {
  assert.deepEqual(classifyEvalExitCode(0), { ok: true, status: "PASS" });
  assert.deepEqual(classifyEvalExitCode(2), { ok: true, status: "REVISE" });
  assert.deepEqual(classifyEvalExitCode(3), { ok: true, status: "REJECT" });
  assert.deepEqual(classifyEvalExitCode(1), { ok: false, status: "ERROR" });
});

test("shouldAllowPublishAfterEval strictly requires PASS and blocks compare regression", () => {
  assert.equal(shouldAllowPublishAfterEval({ status: "PASS" }), true);
  assert.equal(shouldAllowPublishAfterEval({ status: "PASS" }, { regressed: false }), true);
  assert.equal(shouldAllowPublishAfterEval({ status: "PASS" }, { regressed: true }), false);
  assert.equal(shouldAllowPublishAfterEval({ status: "REVISE" }), false);
  assert.equal(shouldAllowPublishAfterEval({ status: "REJECT" }), false);
  assert.equal(shouldAllowPublishAfterEval(undefined), false);
});

test("classifyCompareExitCode maps normal, regressed, and error exit codes", () => {
  assert.deepEqual(classifyCompareExitCode(0), { ok: true, regressed: false });
  assert.deepEqual(classifyCompareExitCode(2), { ok: true, regressed: true });
  assert.deepEqual(classifyCompareExitCode(1), { ok: false, regressed: false });
});

test("evalArtifactPaths resolves canonical InkOS evaluation mirror layout", () => {
  const paths = evalArtifactPaths("/tmp/novels", "高墙与蜂群", 3);
  assert.match(paths.chapterJson, /\/\.inkos\/evaluations\/高墙与蜂群\/chapters\/0003\.json$/);
  assert.match(paths.reviseBrief, /\/\.inkos\/evaluations\/高墙与蜂群\/chapters\/0003\.revise-brief\.md$/);
  assert.match(paths.compareMd, /\/\.inkos\/evaluations\/高墙与蜂群\/comparisons\/0003-latest\.md$/);
});

test("buildEvalReviseBrief preserves word limits, continuity guardrails, and brief body", () => {
  const out = buildEvalReviseBrief({
    reviseBriefMarkdown: "# 改稿任务单\n1. 修复跨章吃书",
    extraGuidance: "保持与第4章衔接",
    targetWords: 2800,
    maxWords: 3300,
  });
  assert.match(out, /不超过 3300 字/);
  assert.match(out, /目标约 2800 字/);
  assert.match(out, /保持与第4章衔接/);
  assert.match(out, /修复跨章吃书/);
  assert.match(out, /必须原味保留的亮点/);
});

test("findFirstPendingProjectionChapter detects pending upstream chapters", () => {
  const root = mkdtempSync(join(tmpdir(), "eval-bridge-test-"));
  try {
    const chDir = join(root, "works", "book-x", "source", "chapters");
    const stDir = join(root, "works", "book-x", "source", "story", "state");
    mkdirSync(chDir, { recursive: true });
    mkdirSync(stDir, { recursive: true });
    writeFileSync(
      join(chDir, "index.json"),
      JSON.stringify([
        { number: 1, title: "一" },
        { number: 2, title: "二", pendingStateProjection: { status: "degraded" } },
        { number: 3, title: "三" },
      ]),
    );
    writeFileSync(join(stDir, "manifest.json"), JSON.stringify({ lastAppliedChapter: 5 }));
    assert.equal(findFirstPendingProjectionChapter(root, "book-x", 3), 2);
    assert.equal(findFirstPendingProjectionChapter(root, "book-x", 2), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildWordLimitSlimBrief keeps redline highlights while targeting maxWords", () => {
  const brief = buildWordLimitSlimBrief({
    currentWords: 3900,
    targetWords: 2800,
    maxWords: 3300,
    reviseBriefMarkdown: "# 头\n\n## 四、改稿红线：必须原味保留的亮点\n- 「把硬件密钥扣在桌面上」\n\n## 五、其他\n忽略",
  });
  assert.match(brief, /3900 字/);
  assert.match(brief, /2800–3300 字/);
  assert.match(brief, /把硬件密钥扣在桌面上/);
  assert.doesNotMatch(brief, /忽略/);
});

test("readSyncedArcEval and isArcSteeringFresh track 3-chapter steering validity accurately", () => {
  const root = mkdtempSync(join(tmpdir(), "eval-arc-bridge-test-"));
  try {
    const paths = evalArcArtifactPaths(root, "高墙与蜂群");
    mkdirSync(paths.baseDir, { recursive: true });
    writeFileSync(
      paths.arcLatestJson,
      JSON.stringify({ runId: "arc-1", mode: "full", fromChapter: 8, toChapter: 13 }),
    );
    writeFileSync(paths.arcSteeringBrief, "# 写前弧光纠偏单\n1. 立即切换战场");
    writeFileSync(paths.cooldownMotifsJson, JSON.stringify({ toChapter: 13, cooldownMotifs: ["屏幕全绿"] }));

    const loaded = readSyncedArcEval(root, "高墙与蜂群");
    assert.ok(loaded);
    assert.equal(loaded.result.toChapter, 13);
    assert.match(loaded.steeringBrief, /立即切换战场/);
    assert.deepEqual(loaded.cooldown.cooldownMotifs, ["屏幕全绿"]);

    // toChapter=13, maxAgeChapters=3 -> fresh for latest 13, 14, 15 (writing ch 14, 15, 16); stale at 16 (writing ch 17)
    assert.equal(isArcSteeringFresh({ arcEval: loaded, latestChapterNumber: 13, maxAgeChapters: 3 }), true);
    assert.equal(isArcSteeringFresh({ arcEval: loaded, latestChapterNumber: 15, maxAgeChapters: 3 }), true);
    assert.equal(isArcSteeringFresh({ arcEval: loaded, latestChapterNumber: 16, maxAgeChapters: 3 }), false);

    // l1-only arc result is treated as stale when full audit is required
    const l1OnlyLoaded = { ...loaded, result: { ...loaded.result, mode: "l1-only" } };
    assert.equal(isArcSteeringFresh({ arcEval: l1OnlyLoaded, latestChapterNumber: 13, maxAgeChapters: 3 }), false);
    assert.equal(
      isArcSteeringFresh({ arcEval: l1OnlyLoaded, latestChapterNumber: 13, maxAgeChapters: 3, requireFullAudit: false }),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildPreWriteContext merges author guidance and arc steering brief cleanly", () => {
  assert.equal(buildPreWriteContext({}), undefined);
  assert.equal(buildPreWriteContext({ userContext: "本章先吃热饭" }), "本章先吃热饭");
  const merged = buildPreWriteContext({
    userContext: "本章切万斯视角",
    arcSteeringBrief: "# 写前弧光纠偏单\n1. 停用三号楼",
  });
  assert.match(merged, /本轮作者最高优先级指导/);
  assert.match(merged, /本章切万斯视角/);
  assert.match(merged, /跨章弧光写前纠偏/);
  assert.match(merged, /停用三号楼/);
});

test("resolveBookEvalProfile prioritizes explicit CLI profile over book.json evalProfile", () => {
  const root = mkdtempSync(join(tmpdir(), "eval-profile-bridge-test-"));
  try {
    const srcDir = join(root, "works", "工位之外", "source");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(srcDir, "book.json"),
      JSON.stringify({ id: "工位之外", title: "工位之外", evalProfile: "workplace-survival" }),
    );
    assert.equal(resolveBookEvalProfile(root, "工位之外", undefined), "workplace-survival");
    assert.equal(resolveBookEvalProfile(root, "工位之外", "auto"), "workplace-survival");
    assert.equal(resolveBookEvalProfile(root, "工位之外", "tomato-scifi"), "tomato-scifi");
    assert.equal(resolveBookEvalProfile(root, "不存在的书", undefined), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
