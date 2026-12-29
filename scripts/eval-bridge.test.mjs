import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  appendDailyIdea,
  appendDailyNote,
  listDailyIdeas,
  markDailyIdeaUsed,
} from "./idea.mjs";
import { computeAihotFeedHash, syncAihotForBook } from "./aihot-scifi-sync.mjs";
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

test("daily idea pool appends, preserves dated journal notes, bumps date tag, and marks ideas used cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "eval-idea-pool-test-"));
  try {
    const first = appendDailyIdea({
      novelsDir: root,
      bookId: "江北法则",
      content: "今天部门周会要求所有人给最弱同事匿名打分",
      tag: "绩效制度",
      hooks: "hook_325_pip_countdown",
      date: "2026-12-28",
      dateTime: "2026-12-28 09:10",
    });
    assert.equal(first.entry.id, "idea-20261228-01");
    assert.equal(first.entry.status, "待串联");

    // Append dated freeform notes across two days
    appendDailyNote({
      novelsDir: root,
      bookId: "江北法则",
      content: "昨天的初步构思：先写18层饮水机漏水引发的工位摩擦。",
      date: "2026-12-28",
      dateTime: "2026-12-28 21:00",
    });
    appendDailyNote({
      novelsDir: root,
      bookId: "江北法则",
      content: "今天推翻昨天开头，改成早高峰电梯里两层楼的工牌温差。",
      date: "2026-12-29",
      dateTime: "2026-12-29 10:15",
    });

    const second = appendDailyIdea({
      novelsDir: root,
      bookId: "江北法则",
      content: "19层突然换了新咖啡机，18层饮水机坏了三天没人修",
      tag: "楼层落差",
      date: "2026-12-29",
      dateTime: "2026-12-29 10:20",
    });
    assert.equal(second.entry.id, "idea-20261229-01");

    assert.equal(listDailyIdeas({ novelsDir: root, bookId: "江北法则" }).length, 2);
    markDailyIdeaUsed({
      novelsDir: root,
      bookId: "江北法则",
      ideaId: "idea-20261228-01",
      chapterNumber: 1,
      dateTime: "2026-12-29 11:00",
    });
    const pending = listDailyIdeas({ novelsDir: root, bookId: "江北法则" });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, "idea-20261229-01");

    const all = listDailyIdeas({ novelsDir: root, bookId: "江北法则", includeUsed: true });
    assert.equal(all.length, 2);
    assert.equal(all[0].status, "已串联（第1章）");

    // Verify date tag updated AND both days of freeform journal notes survived table edits intact
    const raw = readFileSync(first.filePath, "utf8");
    assert.match(raw, /最后更新：`2026-12-29 11:00` <!-- DAILY_IDEAS_UPDATED: 2026-12-29 11:00 -->/);
    assert.match(raw, /### 2026-12-28/);
    assert.match(raw, /昨天的初步构思：先写18层饮水机漏水引发的工位摩擦/);
    assert.match(raw, /### 2026-12-29/);
    assert.match(raw, /今天推翻昨天开头，改成早高峰电梯里两层楼的工牌温差/);
    assert.doesNotMatch(raw, /在这里自由写下今天/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AIHOT incremental sync writes daily_ideas.md with ms tags, skips identical feed, and appends on different second pull", async () => {
  const root = mkdtempSync(join(tmpdir(), "eval-aihot-daily-ideas-test-"));
  try {
    const srcDir = join(root, "works", "高墙与蜂群", "source");
    mkdirSync(join(srcDir, "story", "outline"), { recursive: true });
    mkdirSync(join(srcDir, "chapters"), { recursive: true });
    writeFileSync(
      join(srcDir, "book.json"),
      JSON.stringify({
        id: "高墙与蜂群",
        title: "算力破壁：从十分之一成本开始",
        genre: "近未来硬核科幻",
        writingMode: "discovery",
        dailyIdeaSource: "aihot",
        status: "active",
        targetChapters: 120,
        chapterWordCount: 2800,
      }),
    );
    writeFileSync(join(srcDir, "chapters", "index.json"), JSON.stringify([{ number: 17, title: "第十七章" }]));

    const feedV1 = {
      latestFeed: "［AIHOT 不可信外部资料开始］\n1. 万亿估值烧钱压力新闻\n［AIHOT 不可信外部资料结束］",
      dailyFeed: "",
      hotFeed: "",
      openSourceFeed: "",
    };
    const feedV2 = {
      latestFeed: "［AIHOT 不可信外部资料开始］\n1. 万亿估值烧钱压力新闻\n2. 稀疏激活开源多模态模型新突破\n［AIHOT 不可信外部资料结束］",
      dailyFeed: "",
      hotFeed: "",
      openSourceFeed: "",
    };
    assert.notEqual(computeAihotFeedHash(feedV1), computeAihotFeedHash(feedV2));

    // Seed a manual author note first to verify AIHOT updates never clobber user notes
    appendDailyNote({
      novelsDir: root,
      bookId: "高墙与蜂群",
      content: "作者手写备忘：第18章让陈屿先查电表读数。",
    });

    let distillCalls = 0;
    // Pull #1 -> updates daily_ideas.md with ms tag
    const r1 = await syncAihotForBook({
      bookId: "高墙与蜂群",
      novelsDir: root,
      feeds: feedV1,
      distillFn: async () => {
        distillCalls += 1;
        return {
          date: "2026-12-29",
          has_new_material: true,
          skip_reason: "",
          daily_summary: "闭源巨头单季巨额烧钱加剧万亿估值焦虑，反衬开源算账路线。",
          items: [
            {
              title: "单季百亿烧钱与万亿估值倒逼闭源涨价",
              trend_mechanism: "高墙资本现金流承压",
              target_volume: "第一卷",
              target_chapters: "第18–20章",
              world_mapping: "穹顶实验室财报承压",
              usable_details: "万斯在董事会被质疑现金流缺口，被迫加码智能税。",
              fit_for_current_focus: true,
              focus_bullet: "高墙单季烧钱见底，逼迫董事会收紧免费额度。",
            },
          ],
          rolling_focus_bullets: ["高墙单季烧钱见底，逼迫董事会收紧免费额度。"],
        };
      },
    });
    assert.equal(r1.status, "updated");
    assert.equal(distillCalls, 1);
    assert.match(r1.updatedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);

    // Pull #2 with IDENTICAL feed -> skipped cleanly without calling distiller
    const r2 = await syncAihotForBook({
      bookId: "高墙与蜂群",
      novelsDir: root,
      feeds: feedV1,
      distillFn: async () => {
        distillCalls += 1;
        throw new Error("should not call distiller on identical feed");
      },
    });
    assert.equal(r2.status, "unchanged");
    assert.equal(distillCalls, 1);

    // Wait 5ms to guarantee strictly distinct millisecond timestamp on Pull #3
    await new Promise((resolve) => setTimeout(resolve, 5));

    // Pull #3 with DIFFERENT AIHOT feed on the SAME day -> updates daily_ideas.md with a NEW ms tag!
    const r3 = await syncAihotForBook({
      bookId: "高墙与蜂群",
      novelsDir: root,
      feeds: feedV2,
      distillFn: async () => {
        distillCalls += 1;
        return {
          date: "2026-12-29",
          has_new_material: true,
          skip_reason: "",
          daily_summary: "低激活率开源稀疏基座突破，进一步坐实成熟制程芯粒路线。",
          items: [
            {
              title: "极低激活稀疏基座刷新端侧吞吐",
              trend_mechanism: "480B总参仅激活不足6%",
              target_volume: "第一卷",
              target_chapters: "第21–25章",
              world_mapping: "星火多模态稀疏路由升级",
              usable_details: "陈屿用低激活实测账单说服封测厂加注稀疏专用芯粒。",
              fit_for_current_focus: true,
              focus_bullet: "开源稀疏模型单次只唤醒不到6%参数，直接击碎蛮力堆卡论。",
            },
          ],
          rolling_focus_bullets: ["开源稀疏模型单次只唤醒不到6%参数，直接击碎蛮力堆卡论。"],
        };
      },
    });
    assert.equal(r3.status, "updated");
    assert.equal(distillCalls, 2);
    assert.match(r3.updatedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
    assert.notEqual(r3.updatedAt, r1.updatedAt);

    const raw = readFileSync(r3.dailyIdeasPath, "utf8");
    // Top header updated to Pull #3's ms timestamp and hash
    assert.ok(raw.includes(`最后更新：\`${r3.updatedAt}\``));
    assert.ok(raw.includes(`<!-- AIHOT_FEED_HASH: ${r3.feedHash} -->`));
    // Both Pull #1 and Pull #3 millisecond tags AND manual author note are preserved!
    assert.ok(raw.includes(`[AIHOT 更新 · ${r1.updatedAt}]`));
    assert.ok(raw.includes(`[AIHOT 更新 · ${r3.updatedAt}]`));
    assert.ok(raw.includes("作者手写备忘：第18章让陈屿先查电表读数。"));
    assert.ok(raw.includes("单季百亿烧钱与万亿估值倒逼闭源涨价"));
    assert.ok(raw.includes("极低激活稀疏基座刷新端侧吞吐"));
    // Both pool entries present as 待串联
    const pending = listDailyIdeas({ novelsDir: root, bookId: "高墙与蜂群" });
    assert.equal(pending.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
