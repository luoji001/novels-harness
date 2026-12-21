import { test } from "node:test";
import assert from "node:assert/strict";
import { chapterReviewContentHash } from "../packages/core/dist/utils/chapter-review-hash.js";
import { persistChapterArtifacts } from "../packages/core/dist/pipeline/chapter-persistence.js";
import { qualityGate, syncBook } from "./publisher.mjs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";

const content = "渡口的最后一只船。";
const reviewedContentHash = chapterReviewContentHash(
  "# 第1章 渡口\n\n" + content,
  1,
);
const meta = { reviewedContentHash, observations: [] };
test("落盘时记录真实审稿的正文指纹，审稿不可用时不保留", async () => {
  for (const unavailable of [true, false]) {
    const { entry } = await persistChapterArtifacts({
      chapterNumber: 1,
      chapterTitle: "渡口",
      finalWordCount: 10,
      auditResult: { ...meta, unavailable, summary: "test" },
      loadChapterIndex: async () => [],
      saveChapter: async () => {},
      markBookActiveIfNeeded: async () => {},
    });
    assert.equal(
      entry.reviewedContentHash,
      unavailable ? undefined : reviewedContentHash,
    );
  }
});
test("只接受与最后一次审稿一致的正文", () => {
  assert.equal(qualityGate(meta, content, {}), null);
  assert.ok(qualityGate(meta, content + "修改", {}));
  assert.ok(qualityGate({ observations: [] }, content, {}));
  assert.ok(qualityGate({ ...meta, pendingStateProjection: {} }, content, {}));
  assert.ok(qualityGate(meta, content, { minChapterLength: 1000 }));
});
for (const issue of [
  { code: "review-unavailable" },
  { code: "upstream-revision" },
  { assessment: "unavailable" },
  { assessment: "issue" },
  { category: "execution" },
]) {
  test("拦截 " + JSON.stringify(issue), () =>
    assert.ok(qualityGate({ ...meta, observations: [issue] }, content, {})),
  );
}
test("连接中断重试相同版本，站点持续失败后可从本地记录补发", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "inkos-publisher-test-"));
  const dir = join(root, "works", "draft", "source");
  const previous = { ...process.env };
  const attempts = [];
  let offline = true;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    attempts.push([req.url, JSON.parse(body).revision]);
    if (attempts.length === 1) {
      req.socket.destroy();
      return;
    }
    res.writeHead(offline ? 503 : 200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  t.after(async () => {
    for (const key of ["PUBLISHER_URL", "PUBLISHER_TOKEN"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.env.PUBLISHER_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.PUBLISHER_TOKEN = "local-test-token".repeat(3);
  await mkdir(join(dir, "chapters"), { recursive: true });
  await writeFile(
    join(dir, "book.json"),
    JSON.stringify({
      id: "draft",
      title: "渡口",
      genre: "历史",
      language: "zh",
    }),
  );
  await writeFile(
    join(dir, "chapters", "index.json"),
    JSON.stringify([{ ...meta, number: 1, title: "渡口" }]),
  );
  await writeFile(join(dir, "chapters", "0001_渡口.md"), content);
  await assert.rejects(syncBook(root, "draft"), /503/);
  assert.equal(attempts.length, 3);
  offline = false;
  assert.equal((await syncBook(root, "draft", { retry: true })).sent, 2);
  assert.equal(attempts.length, 5);
  assert.ok(attempts.every(([, rev]) => rev === 1));
  assert.equal((await syncBook(root, "draft")).unchanged, 2);
});
