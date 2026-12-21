import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  writeFile,
  lstat,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chapterDocumentBody } from "../packages/core/dist/utils/chapter-document.js";
import {
  buildLengthSpec,
  countChapterLength,
  chapterLengthDelivery,
} from "../packages/core/dist/utils/length-metrics.js";

const hash = (value) =>
  "sha256:" + createHash("sha256").update(value).digest("hex");
const validId = /^[\p{L}\p{N}_-]{1,100}$/u;
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
async function optional(path, fallback) {
  try {
    return await json(path);
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  }
}

export function qualityGate(meta, content, book) {
  if (
    !content ||
    !meta.reviewedContentHash ||
    meta.reviewedContentHash !== hash(content)
  )
    return "缺少匹配最终正文的审稿，请复审";
  if (meta.pendingStateProjection) return "故事状态未恢复";
  if (
    !Array.isArray(meta.observations) ||
    meta.observations.some(
      (o) =>
        !o ||
        ["review-unavailable", "upstream-revision"].includes(o.code) ||
        o.category === "execution" ||
        ["issue", "unavailable"].includes(o.assessment) ||
        (o.targetHash && o.targetHash !== meta.reviewedContentHash) ||
        (!["resolved", "observation"].includes(o.assessment) &&
          o.category !== "scope"),
    )
  )
    return "审稿存在未处理问题";
  const spec =
    meta.lengthSpec ??
    buildLengthSpec(book.chapterWordCount, book.language, book);
  if (
    chapterLengthDelivery(countChapterLength(content, spec.countingMode), spec)
      ?.status === "needs_revision"
  )
    return "字数超出约定范围";
  return null;
}

export async function bookIds(root) {
  const dirs = await readdir(join(root, "works"), { withFileTypes: true });
  const ids = [];
  for (const dir of dirs) {
    if (!dir.isDirectory() || !validId.test(dir.name)) continue;
    const book = await optional(
      join(root, "works", dir.name, "source", "book.json"),
      null,
    );
    if (book && book.id === dir.name) ids.push(dir.name);
  }
  return ids;
}

export function connection() {
  const { PUBLISHER_TOKEN: token, PUBLISHER_URL: url } = process.env;
  if (!url || !token || token.length < 32)
    throw new Error("请配置 PUBLISHER_URL 与 PUBLISHER_TOKEN");
  const base = new URL(url);
  if (
    base.protocol !== "https:" &&
    !(
      base.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)
    )
  )
    throw new Error("仅本机允许 HTTP");
  return { origin: base.origin, token };
}

async function put(url, token, body, revision) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, {
        method: "PUT",
        redirect: "error",
        body,
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Revision": String(revision),
          "Content-Type": Buffer.isBuffer(body)
            ? "application/octet-stream"
            : "application/json",
        },
      });
      if (r.ok) return await r.json();
      throw Object.assign(new Error(`发布接口 HTTP ${r.status}`), {
        noRetry: r.status < 500 && r.status !== 429,
      });
    } catch (e) {
      if (e.noRetry || i === 2) throw e;
      await delay(300 * 2 ** i);
    }
  }
}

export async function syncBook(root, id, options = {}) {
  if (!validId.test(id)) throw new Error("无效书籍 ID");
  const { origin, token } = connection();
  const stateDir = join(root, ".publisher", hash(origin).slice(7, 23));
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const file = join(stateDir, id + ".json");
  const lock = file + ".lock";
  try {
    await writeFile(lock, String(process.pid), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error.code === "EEXIST")
      throw new Error(`本书正在同步。若上次异常终止，核实进程后再清理 ${lock}`);
    throw error;
  }
  try {
    return await sendBook(root, id, { ...options, origin, token, file });
  } finally {
    await unlink(lock);
  }
}

async function sendBook(
  root,
  id,
  { origin, token, file, chapter, retry = false, whole = false },
) {
  const url = `${origin}/api/v1/publisher/books/${encodeURIComponent(id)}`;
  const dir = join(root, "works", id, "source");
  const book = await json(join(dir, "book.json"));
  if (book.id !== id) throw new Error("书籍目录与 ID 不一致");
  const opts = await optional(join(dir, "publisher.json"), {});
  const state = await optional(file, {});
  const result = { book: id, sent: 0, unchanged: 0, blocked: [] };
  async function persist() {
    const tmp = file + "." + randomUUID();
    await writeFile(tmp, JSON.stringify(state, null, 2), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(tmp, file);
  }
  // Persist intent, not prose or credentials. Every retry rechecks the current source.
  const jobs = [];
  function stage(key, path, payload) {
    const old = state[key];
    const digest = hash(
      Buffer.isBuffer(payload) ? payload : JSON.stringify(payload),
    );
    if (retry && (!old?.pending || old.digest !== digest)) {
      if (old?.pending) result.blocked.push(`${key} 已改变，请重新同步`);
      return;
    }
    if (!whole && old?.digest === digest && !old.pending) {
      result.unchanged++;
      return;
    }
    const revision =
      old?.digest === digest ? old.revision : (old?.revision ?? 0) + 1;
    state[key] = { revision, digest, pending: true };
    jobs.push({ key, path, revision, payload });
  }
  stage("book", "", {
    title: book.title,
    category: opts.category ?? book.genre,
    author: opts.author ?? "佚名",
    summary: opts.summary ?? "",
  });
  if (opts.cover) {
    if (!/^[^/\\]+?\.(png|webp|jpe?g)$/i.test(opts.cover))
      throw new Error("封面必须为 source 目录内的图片文件");
    const path = join(dir, opts.cover);
    const info = await lstat(path);
    if (!info.isFile() || info.size > 5 * 1024 * 1024)
      throw new Error("封面不合法或超过 5MB");
    stage("cover", "/cover", await readFile(path));
  }
  const source = join(dir, "chapters");
  const index = await json(join(source, "index.json"));
  const files = await readdir(source, { withFileTypes: true });
  const seen = new Set();
  for (const meta of index.sort((a, b) => a.number - b.number)) {
    const n = meta.number;
    if (!Number.isSafeInteger(n) || n < 1 || seen.has(n))
      throw new Error("章节索引重复或无效");
    seen.add(n);
    if ((chapter && n !== chapter) || (retry && !state[n]?.pending)) continue;
    const matches = files.filter(
      (f) => f.isFile() && Number(/^(\d+)_.*\.md$/.exec(f.name)?.[1]) === n,
    );
    if (matches.length !== 1) throw new Error(`第 ${n} 章文件缺失或重号`);
    const raw = await readFile(join(source, matches[0].name), "utf8");
    const content = chapterDocumentBody(
      raw,
      n,
      meta.title,
      book.language,
    ).trim();
    const reason = qualityGate(meta, content, book);
    if (reason) {
      result.blocked.push(`第 ${n} 章：${reason}`);
      continue;
    }
    stage(String(n), `/chapters/${n}`, {
      title: meta.title,
      content,
      reviewStatus: "passed",
      contentHash: meta.reviewedContentHash,
    });
  }
  if (chapter && !seen.has(chapter)) throw new Error(`找不到第 ${chapter} 章`);
  if (jobs.length) await persist();
  for (const { key, path, revision, payload } of jobs) {
    const body = Buffer.isBuffer(payload)
      ? payload
      : JSON.stringify({ revision, ...payload });
    await put(url + path, token, body, revision);
    state[key].pending = false;
    await persist();
    result.sent++;
  }
  return result;
}
