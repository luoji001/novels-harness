import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import { bookIds, syncBook } from "./publisher.mjs";

async function main() {
  const { values } = parseArgs({
    options: {
      dir: { type: "string" },
      book: { type: "string" },
      chapter: { type: "string" },
      all: { type: "boolean" },
      whole: { type: "boolean" },
      single: { type: "boolean" },
      retry: { type: "boolean" },
    },
  });
  const root = resolve(
    values.dir ?? fileURLToPath(new URL("../novels", import.meta.url)),
  );
  const envPath = join(root, ".env");
  if (existsSync(envPath)) {
    const parsed = parseEnv(readFileSync(envPath, "utf8"));
    for (const key of ["PUBLISHER_URL", "PUBLISHER_TOKEN"]) {
      if (!process.env[key] && parsed[key]) process.env[key] = parsed[key];
    }
  }
  if (
    Boolean(values.book) === Boolean(values.all) ||
    (values.single && !values.chapter) ||
    (values.whole && values.retry) ||
    (values.chapter &&
      (values.whole || values.all || !/^[1-9]\d{0,6}$/.test(values.chapter)))
  )
    throw new Error(
      "请指定 --book <id> [--chapter <n>] 或 --all，可选 --dir <工作区>、--retry",
    );
  const ids = values.book ? [values.book] : await bookIds(root);
  if (!ids.length) throw new Error("未找到长篇小说");
  for (const id of ids) {
    try {
      const result = await syncBook(root, id, {
        chapter: Number(values.chapter) || undefined,
        retry: values.retry,
        whole: values.whole,
      });
      console.log(JSON.stringify(result));
      if (result.blocked.length) process.exitCode = 2;
    } catch (e) {
      console.error(`${id}: ${e.message}`);
      process.exitCode = 1;
    }
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
