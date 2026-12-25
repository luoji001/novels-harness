import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildEvalReviseBrief,
  buildWordLimitSlimBrief,
  classifyEvalExitCode,
  evalArtifactPaths,
  findFirstPendingProjectionChapter,
  shouldAllowPublishAfterEval,
} from "./eval-bridge.mjs";

test("classifyEvalExitCode maps PASS/REVISE/REJECT/ERROR accurately", () => {
  assert.deepEqual(classifyEvalExitCode(0), { ok: true, status: "PASS" });
  assert.deepEqual(classifyEvalExitCode(2), { ok: true, status: "REVISE" });
  assert.deepEqual(classifyEvalExitCode(3), { ok: true, status: "REJECT" });
  assert.deepEqual(classifyEvalExitCode(1), { ok: false, status: "ERROR" });
});

test("shouldAllowPublishAfterEval strictly requires PASS", () => {
  assert.equal(shouldAllowPublishAfterEval({ status: "PASS" }), true);
  assert.equal(shouldAllowPublishAfterEval({ status: "REVISE" }), false);
  assert.equal(shouldAllowPublishAfterEval({ status: "REJECT" }), false);
  assert.equal(shouldAllowPublishAfterEval(undefined), false);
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
