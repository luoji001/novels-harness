#!/usr/bin/env node
/**
 * 每日灵感创作文档管理工具（Discovery / 园丁生长型写作默认配套）
 *
 * 维护书籍的 `source/story/daily_ideas.md` 双区模板与毫秒级内置更新日期标签：
 *   - 顶部内置时间标签：`> 最后更新：YYYY-MM-DD HH:mm:ss.SSS <!-- DAILY_IDEAS_UPDATED: ... -->`
 *   - 一、快速灵感池（短句速记与串联状态表格，`add` / `list` / `use`）
 *   - 二、每日灵感创作区（按 `### YYYY-MM-DD` 持续记录长段灵感、AIHOT 拉取更新与迭代，`note` 或直接编辑）
 *
 * 用法：
 *   pnpm idea add --book 江北法则 "今天开会看到一个很讽刺的事……" [--tag 会议话术] [--hooks hook_xxx]
 *   pnpm idea note --book 江北法则 "今天的完整想法更新：……"
 *   pnpm idea list --book 江北法则 [--all]
 *   pnpm idea use --book 江北法则 --id idea-20261229-01 --chapter 1
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

export const DAILY_IDEAS_JOURNAL_MARKER = "<!-- DAILY_IDEAS_JOURNAL_START -->";

const JOURNAL_PLACEHOLDER_RE = /^-\s*（在这里自由写下.*?）\s*$/;
const AIHOT_FEED_HASH_RE = /<!--\s*AIHOT_FEED_HASH:\s*([a-zA-Z0-9_-]+)\s*-->/;
const AIHOT_UPDATE_TAG_RE = /<!--\s*AIHOT_UPDATE_TAG:/;

export function dailyIdeasPath(novelsDir, bookId) {
  return join(resolve(novelsDir), "works", bookId, "source", "story", "daily_ideas.md");
}

export function getBeijingStamp(now = new Date()) {
  const date = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(now);
  const ms = String(now.getMilliseconds()).padStart(3, "0");
  const timeMs = `${time}.${ms}`;
  return {
    date,
    timeMs,
    dateTime: `${date} ${timeMs}`,
    epochMs: now.getTime(),
  };
}

export function extractAihotFeedHash(raw) {
  const match = String(raw ?? "").match(AIHOT_FEED_HASH_RE);
  return match ? match[1] : undefined;
}

export function hasAihotDailyIdeasSection(raw) {
  return AIHOT_UPDATE_TAG_RE.test(String(raw ?? ""));
}

function buildHeader(dateTime, aihotFeedHash) {
  const hashComment = aihotFeedHash ? ` <!-- AIHOT_FEED_HASH: ${aihotFeedHash} -->` : "";
  return [
    "# 每日灵感创作文档（Discovery 生长模式）",
    "",
    "> 创作模式：`discovery`（园丁 / 每日灵感串联）",
    `> 最后更新：\`${dateTime}\` <!-- DAILY_IDEAS_UPDATED: ${dateTime} -->${hashComment}`,
    "> 使用说明：本文件随每日灵感持续更新演进——既可在上方「快速灵感池」通过 `pnpm idea add` 速记一句话，也可在下方「每日灵感创作区」按日期（`### YYYY-MM-DD`）自由写场景片段、对话草稿、人物念头，或接收 AIHOT 每次增量拉取的脱敏 AI 趋势（带毫秒级更新标签）。Planner 与 Writer 会优先读取最新内容并与既成事实、活跃伏笔有机串联。",
    "",
    "## 一、快速灵感池（短句速记与串联状态）",
    "",
    "| idea_id | 记录日期 | 状态 | 标签 | 建议关联线头 | 灵感碎片内容 |",
    "| --- | --- | --- | --- | --- | --- |",
    "",
  ].join("\n");
}

function buildDefaultJournalSection(date) {
  return [
    DAILY_IDEAS_JOURNAL_MARKER,
    "## 二、每日灵感创作区（按日期持续更新）",
    "",
    `### ${date}`,
    "- （在这里自由写下今天的真实观察、场景片段、对白草稿、人物新念头，或对昨天想法的迭代与推翻。）",
    "",
  ].join("\n");
}

export function buildDefaultDailyIdeasMarkdown({ date, dateTime } = getBeijingStamp()) {
  return `${buildHeader(dateTime)}\n${buildDefaultJournalSection(date)}`;
}

function atomicWriteSync(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, filePath);
}

function escapeCell(text) {
  return String(text ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(/\|/g, "｜")
    .trim();
}

function splitUpperAndJournal(raw, fallbackDate) {
  const text = String(raw ?? "");
  const markerIdx = text.indexOf(DAILY_IDEAS_JOURNAL_MARKER);
  if (markerIdx !== -1) {
    return {
      upper: text.slice(0, markerIdx),
      journalSection: `${text.slice(markerIdx).trimEnd()}\n`,
    };
  }
  const headingMatch = text.match(/^##\s+(?:二、每日灵感创作区|2\.\s+Daily Journal).*$/m);
  if (headingMatch && headingMatch.index !== undefined) {
    const rest = text.slice(headingMatch.index).trimEnd();
    return {
      upper: text.slice(0, headingMatch.index),
      journalSection: `${DAILY_IDEAS_JOURNAL_MARKER}\n${rest}\n`,
    };
  }
  return {
    upper: text,
    journalSection: buildDefaultJournalSection(fallbackDate),
  };
}

export function parseDailyIdeasMarkdown(raw) {
  const { upper } = splitUpperAndJournal(raw, "");
  const rows = [];
  for (const line of upper.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cols = trimmed
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cols.length < 6) continue;
    if (cols[0] === "idea_id" || /^[-:]+$/.test(cols[0])) continue;
    rows.push({
      id: cols[0],
      date: cols[1],
      status: cols[2],
      tag: cols[3],
      hooks: cols[4],
      content: cols[5],
    });
  }
  return rows;
}

function renderDailyIdeasMarkdown(rows, { date, dateTime, journalSection, aihotFeedHash }) {
  const header = buildHeader(dateTime, aihotFeedHash);
  const body = rows
    .map((r) => `| ${r.id} | ${r.date} | ${r.status} | ${r.tag || "-"} | ${r.hooks || "-"} | ${escapeCell(r.content)} |`)
    .join("\n");
  const tablePart = body ? `${header}${body}\n\n` : `${header}\n`;
  const journal = (journalSection || buildDefaultJournalSection(date)).trimEnd();
  return `${tablePart}${journal}\n`;
}

function appendBlockUnderDate(journalSection, date, blockText, { blankLineBefore = false } = {}) {
  const lines = journalSection.replace(/\r\n/g, "\n").split("\n");
  const dateHeading = `### ${date}`;
  const headingIdx = lines.findIndex((line) => line.trim() === dateHeading);

  if (headingIdx !== -1) {
    let sectionEnd = lines.length;
    for (let i = headingIdx + 1; i < lines.length; i += 1) {
      if (/^###\s+/.test(lines[i])) {
        sectionEnd = i;
        break;
      }
    }
    const before = lines.slice(0, headingIdx + 1);
    const bodyLines = lines
      .slice(headingIdx + 1, sectionEnd)
      .filter((line) => !JOURNAL_PLACEHOLDER_RE.test(line.trim()));
    while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === "") {
      bodyLines.pop();
    }
    const after = lines.slice(sectionEnd);
    const merged = [
      ...before,
      ...bodyLines,
      ...(blankLineBefore && bodyLines.length > 0 ? [""] : []),
      blockText,
      ...(after.length > 0 ? ["", ...after] : []),
    ];
    return `${merged.join("\n").trimEnd()}\n`;
  }

  const trimmed = journalSection.trimEnd();
  return `${trimmed}\n\n${dateHeading}\n${blockText}\n`;
}

export function appendDailyIdea({ novelsDir, bookId, content, tag = "-", hooks = "-", date, dateTime }) {
  const clean = String(content ?? "").trim();
  if (!clean) throw new Error("灵感内容不能为空");
  const filePath = dailyIdeasPath(novelsDir, bookId);
  const stamp = getBeijingStamp();
  const d = date ?? stamp.date;
  const dt = dateTime ?? (date ? `${date} ${stamp.timeMs}` : stamp.dateTime);
  const raw = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const existing = raw ? parseDailyIdeasMarkdown(raw) : [];
  const existingFeedHash = extractAihotFeedHash(raw);
  const { journalSection } = raw
    ? splitUpperAndJournal(raw, d)
    : { journalSection: buildDefaultJournalSection(d) };
  const dateCompact = d.replace(/-/g, "");
  const sameDayCount = existing.filter((r) => r.id.startsWith(`idea-${dateCompact}-`)).length;
  const id = `idea-${dateCompact}-${String(sameDayCount + 1).padStart(2, "0")}`;
  const entry = {
    id,
    date: d,
    status: "待串联",
    tag: escapeCell(tag) || "-",
    hooks: escapeCell(hooks) || "-",
    content: escapeCell(clean),
  };
  const updated = [...existing, entry];
  atomicWriteSync(
    filePath,
    renderDailyIdeasMarkdown(updated, { date: d, dateTime: dt, journalSection, aihotFeedHash: existingFeedHash }),
  );
  return { filePath, entry, updatedAt: dt };
}

export function appendDailyNote({ novelsDir, bookId, content, date, dateTime }) {
  const clean = String(content ?? "").trim();
  if (!clean) throw new Error("每日灵感记录不能为空");
  const filePath = dailyIdeasPath(novelsDir, bookId);
  const stamp = getBeijingStamp();
  const d = date ?? stamp.date;
  const dt = dateTime ?? (date ? `${date} ${stamp.timeMs}` : stamp.dateTime);
  const raw = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const existingRows = raw ? parseDailyIdeasMarkdown(raw) : [];
  const existingFeedHash = extractAihotFeedHash(raw);
  const { journalSection } = raw
    ? splitUpperAndJournal(raw, d)
    : { journalSection: buildDefaultJournalSection(d) };

  const noteLines = clean.split(/\r?\n/).map((line) => line.trimEnd());
  const formattedNote = noteLines.length === 1
    ? `- ${noteLines[0]}`
    : [`- ${noteLines[0]}`, ...noteLines.slice(1).map((l) => (l ? `  ${l}` : ""))].join("\n");

  const nextJournal = appendBlockUnderDate(journalSection, d, formattedNote);
  atomicWriteSync(
    filePath,
    renderDailyIdeasMarkdown(existingRows, {
      date: d,
      dateTime: dt,
      journalSection: nextJournal,
      aihotFeedHash: existingFeedHash,
    }),
  );
  return { filePath, date: d, updatedAt: dt };
}

/**
 * 将一次增量 AIHOT 拉取结果写入书籍的 `source/story/daily_ideas.md`：
 *   - 刷新顶部毫秒级更新标签与 `AIHOT_FEED_HASH`
 *   - 将新增脱敏条目去重追加到「一、快速灵感池」（带毫秒 tag）
 *   - 在「二、每日灵感创作区」当日 `### YYYY-MM-DD` 下追加带毫秒级更新时间标签的小节，
 *     保留当日早先批次与作者手写灵感，实现同日多次不同内容拉取的完整增量留痕。
 */
export function mergeAihotUpdateIntoDailyIdeas({
  novelsDir,
  bookId,
  result,
  feedHash,
  writtenCount = 0,
  date,
  dateTime,
  now,
}) {
  const stamp = getBeijingStamp(now ?? new Date());
  const d = date ?? stamp.date;
  const dt = dateTime ?? (date ? `${date} ${stamp.timeMs}` : stamp.dateTime);
  const timeMs = dt.includes(" ") ? dt.slice(dt.indexOf(" ") + 1) : stamp.timeMs;

  const filePath = dailyIdeasPath(novelsDir, bookId);
  const raw = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const existingRows = raw ? parseDailyIdeasMarkdown(raw) : [];
  const { journalSection } = raw
    ? splitUpperAndJournal(raw, d)
    : { journalSection: buildDefaultJournalSection(d) };

  const items = Array.isArray(result?.items) ? result.items : [];
  const bullets = Array.isArray(result?.rolling_focus_bullets)
    ? result.rolling_focus_bullets.map((b) => String(b).replace(/^[-*•]\s*/, "").trim()).filter(Boolean)
    : [];

  const dateCompact = d.replace(/-/g, "");
  let nextSeq = existingRows.filter((r) => r.id.startsWith(`idea-${dateCompact}-`)).length;
  const addedIdeaIds = [];
  const nextRows = [...existingRows];

  for (const item of items) {
    const title = String(item?.title ?? "").trim();
    const summaryText = String(item?.focus_bullet || item?.world_mapping || item?.usable_details || "").trim();
    if (!title && !summaryText) continue;
    const cellContent = escapeCell(title ? `【${title}】${summaryText}` : summaryText);
    const titleMarker = title ? `【${escapeCell(title)}】` : cellContent;
    const alreadyExists = nextRows.some(
      (row) => row.content === cellContent || (title && row.content.includes(titleMarker)),
    );
    if (alreadyExists) continue;
    nextSeq += 1;
    const id = `idea-${dateCompact}-${String(nextSeq).padStart(2, "0")}`;
    addedIdeaIds.push(id);
    nextRows.push({
      id,
      date: d,
      status: "待串联",
      tag: escapeCell(`AIHOT@${timeMs}`),
      hooks: escapeCell(item?.target_chapters || "-"),
      content: cellContent,
    });
  }

  // Fallback: if items empty but bullets exist, capture new bullets into pool
  if (items.length === 0 && bullets.length > 0) {
    for (const bullet of bullets.slice(0, 3)) {
      const cellContent = escapeCell(bullet);
      if (nextRows.some((row) => row.content === cellContent)) continue;
      nextSeq += 1;
      const id = `idea-${dateCompact}-${String(nextSeq).padStart(2, "0")}`;
      addedIdeaIds.push(id);
      nextRows.push({
        id,
        date: d,
        status: "待串联",
        tag: escapeCell(`AIHOT@${timeMs}`),
        hooks: "-",
        content: cellContent,
      });
    }
  }

  const blockLines = [
    `#### \`[AIHOT 更新 · ${dt}]\` <!-- AIHOT_UPDATE_TAG: ${dt} | hash:${feedHash || "-"} -->`,
  ];
  if (result?.daily_summary) {
    blockLines.push(`- **本轮主旨**（已写 ${writtenCount} 章）：${String(result.daily_summary).trim()}`);
  }
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const title = String(item?.title ?? `灵感 ${i + 1}`).trim();
    const scope = [item?.target_volume, item?.target_chapters].filter(Boolean).join(" / ");
    const detail = String(item?.usable_details || item?.world_mapping || item?.trend_mechanism || "").trim();
    blockLines.push(`- **新提炼 ${i + 1} · ${title}**${scope ? `（${scope}）` : ""}：${detail}`);
  }
  if (bullets.length > 0) {
    blockLines.push("- **下章可直接串联要点**：");
    for (const bullet of bullets) {
      blockLines.push(`  - ${bullet}`);
    }
  }

  const nextJournal = appendBlockUnderDate(journalSection, d, blockLines.join("\n"), {
    blankLineBefore: true,
  });

  atomicWriteSync(
    filePath,
    renderDailyIdeasMarkdown(nextRows, {
      date: d,
      dateTime: dt,
      journalSection: nextJournal,
      aihotFeedHash: feedHash || extractAihotFeedHash(raw),
    }),
  );

  return {
    filePath,
    date: d,
    updatedAt: dt,
    addedIdeaIds,
    feedHash,
  };
}

export function markDailyIdeaUsed({ novelsDir, bookId, ideaId, chapterNumber, dateTime }) {
  const filePath = dailyIdeasPath(novelsDir, bookId);
  if (!existsSync(filePath)) {
    throw new Error(`未找到灵感文件: ${filePath}`);
  }
  const stamp = getBeijingStamp();
  const dt = dateTime ?? stamp.dateTime;
  const raw = readFileSync(filePath, "utf8");
  const rows = parseDailyIdeasMarkdown(raw);
  const existingFeedHash = extractAihotFeedHash(raw);
  const { journalSection } = splitUpperAndJournal(raw, stamp.date);
  let found = false;
  const updated = rows.map((r) => {
    if (r.id !== ideaId) return r;
    found = true;
    return {
      ...r,
      status: chapterNumber ? `已串联（第${chapterNumber}章）` : "已串联",
    };
  });
  if (!found) throw new Error(`未找到灵感 ID: ${ideaId}`);
  atomicWriteSync(
    filePath,
    renderDailyIdeasMarkdown(updated, {
      date: stamp.date,
      dateTime: dt,
      journalSection,
      aihotFeedHash: existingFeedHash,
    }),
  );
  return { filePath, ideaId, updatedAt: dt };
}

export function listDailyIdeas({ novelsDir, bookId, includeUsed = false }) {
  const filePath = dailyIdeasPath(novelsDir, bookId);
  if (!existsSync(filePath)) return [];
  const rows = parseDailyIdeasMarkdown(readFileSync(filePath, "utf8"));
  return includeUsed ? rows : rows.filter((r) => r.status.includes("待串联"));
}

function parseCliArgs(argv) {
  const cmd = argv[0];
  const opts = {
    cmd,
    dir: resolve(REPO_ROOT, "novels"),
    book: undefined,
    tag: "-",
    hooks: "-",
    id: undefined,
    chapter: undefined,
    date: undefined,
    all: false,
    positionals: [],
  };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--dir") opts.dir = resolve(next());
    else if (arg === "--book") opts.book = next();
    else if (arg === "--tag") opts.tag = next();
    else if (arg === "--hooks") opts.hooks = next();
    else if (arg === "--id") opts.id = next();
    else if (arg === "--chapter") opts.chapter = Number.parseInt(next(), 10);
    else if (arg === "--date") opts.date = next();
    else if (arg === "--all") opts.all = true;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else opts.positionals.push(arg);
  }
  return opts;
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.cmd || opts.help) {
    console.log(`用法:
  pnpm idea add --book <bookId> "<短句灵感碎片>" [--tag <标签>] [--hooks <hookId>]
  pnpm idea note --book <bookId> "<当日灵感创作区笔记/场景草稿/想法迭代>" [--date YYYY-MM-DD]
  pnpm idea list --book <bookId> [--all]
  pnpm idea use --book <bookId> --id <ideaId> [--chapter <n>]`);
    process.exit(0);
  }
  if (!opts.book) {
    console.error("错误：请通过 --book <bookId> 指定书籍 ID");
    process.exit(1);
  }
  if (opts.cmd === "add") {
    const content = opts.positionals.join(" ").trim();
    const { filePath, entry, updatedAt } = appendDailyIdea({
      novelsDir: opts.dir,
      bookId: opts.book,
      content,
      tag: opts.tag,
      hooks: opts.hooks,
      date: opts.date,
    });
    console.log(`已记录每日灵感 ${entry.id} (${updatedAt}) -> ${filePath}`);
    console.log(`  [${entry.tag}] ${entry.content}`);
  } else if (opts.cmd === "note") {
    const content = opts.positionals.join(" ").trim();
    const { filePath, date, updatedAt } = appendDailyNote({
      novelsDir: opts.dir,
      bookId: opts.book,
      content,
      date: opts.date,
    });
    console.log(`已写入 ${date} 每日灵感创作区 (${updatedAt}) -> ${filePath}`);
  } else if (opts.cmd === "list") {
    const rows = listDailyIdeas({ novelsDir: opts.dir, bookId: opts.book, includeUsed: opts.all });
    if (rows.length === 0) {
      console.log(`《${opts.book}》当前无${opts.all ? "" : "待串联"}灵感池条目（可在 story/daily_ideas.md 下方创作区直接查看日期日志）。`);
    } else {
      for (const r of rows) {
        console.log(`${r.id} | ${r.status} | [${r.tag}] | 线索:${r.hooks} | ${r.content}`);
      }
    }
  } else if (opts.cmd === "use") {
    if (!opts.id) {
      console.error("错误：请通过 --id <ideaId> 指定要标记的灵感 ID");
      process.exit(1);
    }
    const res = markDailyIdeaUsed({
      novelsDir: opts.dir,
      bookId: opts.book,
      ideaId: opts.id,
      chapterNumber: opts.chapter,
    });
    console.log(`已更新灵感状态 (${res.updatedAt}): ${res.ideaId} -> ${res.filePath}`);
  } else {
    console.error(`未知子命令: ${opts.cmd}`);
    process.exit(1);
  }
}
