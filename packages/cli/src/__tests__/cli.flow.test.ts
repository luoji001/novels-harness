import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorkManifest, saveWorkManifest } from "@actalk/inkos-core";

const testDir = dirname(fileURLToPath(import.meta.url));
const cliEntry = resolve(testDir, "..", "..", "dist", "index.js");

describe("CLI mini-flows", () => {
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await mkdtemp(join(tmpdir(), "inkos-cli-flow-"));
  });

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });

  it("initializes a project and round-trips structured configuration", async () => {
    run(["init"]);
    run(["config", "set", "llm.provider", "anthropic"]);
    const shown = JSON.parse(run(["config", "show"]));

    expect({
      provider: shown.llm.provider,
      worksDirectory: (await stat(join(projectDir, "works"))).isDirectory(),
      nodeVersion: (await readFile(join(projectDir, ".node-version"), "utf-8")).trim(),
    }).toEqual({
      provider: "anthropic",
      worksDirectory: true,
      nodeVersion: "22",
    });
  });

  it("switches vLLM on and off without overwriting the cloud roles or using an API", async () => {
    const path = join(projectDir, "inkos.json");
    const cloud = { writer: "gemini-2.5-pro", auditor: "gemini-2.5-flash" };
    await writeFile(path, JSON.stringify({
      name: "novels", version: "0.1.0", modelOverrides: cloud,
      llm: { service: "google", model: cloud.writer, defaultModel: cloud.writer, provider: "openai",
        configSource: "studio", baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        services: [
          { service: "google", models: Object.values(cloud) },
          { service: "vllm", models: ["local-8b", "review"], baseUrl: "http://127.0.0.1:18081/v1" },
        ],
      },
    }));
    run(["--service", "vllm", "config", "set-model", "auditor", "review"]);
    const staged = JSON.parse(await readFile(path, "utf8"));
    expect(staged.llm.service).toBe("google");
    expect(staged.modelOverrides).toEqual(cloud);
    run(["config", "use-service", "vllm"]);
    expect(JSON.parse(run(["config", "show-models", "--json"]))).toEqual({
      defaultModel: "local-8b", overrides: { auditor: "review" },
    });
    run(["config", "use-service", "google"]);
    expect(JSON.parse(run(["config", "show-models", "--json"]))).toEqual({
      defaultModel: cloud.writer, overrides: cloud,
    });
    expect(JSON.parse(await readFile(path, "utf8")).llm.services[1]).toEqual(staged.llm.services[1]);
  }, 15000);

  it("lists and inspects canonical Works through one surface", async () => {
    run(["init"]);
    await saveWorkManifest(projectDir, createWorkManifest({
      id: "cli-script",
      title: "CLI Script",
      profileId: "script",
      language: "en",
    }));

    const listed = JSON.parse(run(["work", "list", "--json"])) as {
      works: Array<{ id: string; profileId: string }>;
    };
    const shown = JSON.parse(run(["work", "show", "cli-script", "--json"])) as {
      work: { id: string; profileId: string };
      episodes: unknown[];
    };

    expect({
      listed: listed.works.map((work) => [work.id, work.profileId]),
      shown: [shown.work.id, shown.work.profileId],
      episodeCount: shown.episodes.length,
    }).toEqual({
      listed: [["cli-script", "script"]],
      shown: ["cli-script", "script"],
      episodeCount: 0,
    });
  });

  function run(args: string[]): string {
    return execFileSync("node", [cliEntry, ...args], {
      cwd: projectDir,
      encoding: "utf-8",
      timeout: 15_000,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("INKOS_"))),
        HOME: projectDir,
      },
    });
  }
});
