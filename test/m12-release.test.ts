import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_CLI, MIN_CLAUDE_VERSION } from "../src/engine/local/claude/driver.js";
import {
  fetchClaudeRelease,
  installClaudeRelease,
  platformPackage,
} from "../src/engine/local/claude/release.js";
import {
  downloadVerified,
  fetchJson,
  installArchive,
  reportedVersion,
} from "../src/engine/local/cli-download.js";
import { CliVersions } from "../src/engine/local/cli-versions.js";
import { CODEX_CLI } from "../src/engine/local/codex/driver.js";
import {
  assetName,
  CODEX_REQUIRED,
  fetchCodexRelease,
  installCodexRelease,
} from "../src/engine/local/codex/release.js";
import { temporaryDir } from "./m2-fixtures.js";

const posixOnly = it.skipIf(process.platform === "win32");

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("네트워크 금지")));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const hex256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const hex512 = (data: Buffer | string) => createHash("sha512").update(data).digest("hex");

/** files의 경로(/로 나눔)와 내용으로 .tar.gz를 만든다. 내용이 #!로 시작하면 실행 파일로 둔다. */
async function tarball(files: Record<string, string>): Promise<Buffer> {
  const base = await temporaryDir();
  const src = join(base, "src");
  await mkdir(src);
  for (const [path, content] of Object.entries(files)) {
    const full = join(src, ...path.split("/"));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
    if (content.startsWith("#!")) await chmod(full, 0o755);
  }
  const out = join(base, "out.tar.gz");
  execFileSync("tar", ["-czf", out, "-C", src, "."]);
  return readFile(out);
}

const script = (line: string) => `#!/bin/sh\necho "${line}"\n`;

function serve(routes: Record<string, () => Response>) {
  return vi.fn<typeof fetch>(async (input) => {
    const route = routes[String(input)];
    if (!route) return new Response("없음", { status: 404 });
    return route();
  });
}

async function listOrEmpty(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

// ───────────────────────── Codex 배포 목록 ─────────────────────────

const CODEX_LIST = "https://api.github.com/repos/openai/codex/releases/latest";
const codexVersion = "0.180.0";
const codexUrl = "https://github.com/openai/codex/releases/download/rust-v0.180.0/pkg.tar.gz";

function codexManifest(
  overrides: Record<string, unknown> = {},
  asset: Record<string, unknown> = {},
) {
  return {
    tag_name: `rust-v${codexVersion}`,
    assets: [
      {
        name: "codex-x86_64-unknown-linux-musl.tar.gz",
        digest: `sha256:${"1".repeat(64)}`,
        browser_download_url: "https://example.org/linux",
      },
      {
        name: assetName(),
        digest: `sha256:${"a".repeat(64)}`,
        browser_download_url: codexUrl,
        ...asset,
      },
    ],
    ...overrides,
  };
}

describe("§4 Codex 배포 목록", () => {
  it("asset 이름은 아키텍처를 따른다", () => {
    expect(assetName("x64")).toBe("codex-package-x86_64-pc-windows-msvc.tar.gz");
    expect(assetName("arm64")).toBe("codex-package-aarch64-pc-windows-msvc.tar.gz");
  });

  it.each([`rust-v${codexVersion}`, `v${codexVersion}`])(
    "tag %s에서 버전과 받을 정보를 읽는다",
    async (tag) => {
      const fetcher = serve({
        [CODEX_LIST]: () => Response.json(codexManifest({ tag_name: tag })),
      });
      expect(await fetchCodexRelease(fetcher)).toEqual({
        version: codexVersion,
        url: codexUrl,
        sha256: "a".repeat(64),
      });
      expect(String(fetcher.mock.calls[0]?.[0])).toBe(CODEX_LIST);
    },
  );

  it.each([
    ["버전이 아닌 tag", { tag_name: "nightly" }, {}],
    ["경로가 든 tag", { tag_name: "rust-v../1" }, {}],
    ["asset 없음", { assets: [] }, {}],
    ["sha1 digest", {}, { digest: `sha1:${"a".repeat(40)}` }],
    ["짧은 digest", {}, { digest: `sha256:${"a".repeat(63)}` }],
    ["16진수 아닌 digest", {}, { digest: `sha256:${"z".repeat(64)}` }],
    ["digest 없음", {}, { digest: null }],
    ["http 주소", {}, { browser_download_url: "http://example.org/pkg.tar.gz" }],
  ])("%s는 던진다", async (_name, overrides, asset) => {
    const fetcher = serve({ [CODEX_LIST]: () => Response.json(codexManifest(overrides, asset)) });
    await expect(fetchCodexRelease(fetcher)).rejects.toThrow();
  });

  it("HTTP 오류는 던진다", async () => {
    const fetcher = serve({ [CODEX_LIST]: () => Response.json(codexManifest(), { status: 503 }) });
    await expect(fetchCodexRelease(fetcher)).rejects.toThrow();
  });
});

// ───────────────────────── Claude 배포 목록 ─────────────────────────

const SDK_LATEST = "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/latest";
const sdkVersion = "0.9.1";
const platform = platformPackage();
const PLATFORM_DOC = `https://registry.npmjs.org/${platform}/${sdkVersion}`;
const claudeUrl = `https://registry.npmjs.org/${platform}/-/pkg-${sdkVersion}.tgz`;

function claudeRoutes(
  latest: Record<string, unknown> = {},
  dist: Record<string, unknown> = {},
  integrityOf: Buffer | string = "tarball",
) {
  const integrity = `sha512-${createHash("sha512").update(integrityOf).digest("base64")}`;
  return serve({
    [SDK_LATEST]: () =>
      Response.json({
        name: "@anthropic-ai/claude-agent-sdk",
        version: sdkVersion,
        claudeCodeVersion: "2.1.400",
        optionalDependencies: { [platform]: sdkVersion, "@anthropic-ai/other": "1.0.0" },
        ...latest,
      }),
    [PLATFORM_DOC]: () => Response.json({ dist: { tarball: claudeUrl, integrity, ...dist } }),
  });
}

describe("§5 Claude 배포 목록", () => {
  it("플랫폼 패키지 이름은 아키텍처를 따른다", () => {
    expect(platformPackage("x64")).toBe("@anthropic-ai/claude-agent-sdk-win32-x64");
    expect(platformPackage("arm64")).toBe("@anthropic-ai/claude-agent-sdk-win32-arm64");
  });

  it("claudeCodeVersion이 버전이고 integrity는 16진수로 바꾼다", async () => {
    const fetcher = claudeRoutes();
    expect(await fetchClaudeRelease(fetcher)).toEqual({
      version: "2.1.400",
      url: claudeUrl,
      sha512: hex512("tarball"),
    });
  });

  it("MIN_CLAUDE_VERSION과 같은 버전은 받는다", async () => {
    const fetcher = claudeRoutes({ claudeCodeVersion: MIN_CLAUDE_VERSION });
    expect((await fetchClaudeRelease(fetcher)).version).toBe(MIN_CLAUDE_VERSION);
  });

  it.each([
    ["MIN보다 낮은 버전", { claudeCodeVersion: "2.1.326" }, {}],
    ["MIN보다 낮은 부 버전", { claudeCodeVersion: "2.0.999" }, {}],
    ["버전 없음", { claudeCodeVersion: undefined }, {}],
    ["경로가 든 버전", { claudeCodeVersion: "2.1.400/../x" }, {}],
    ["플랫폼 패키지 없음", { optionalDependencies: {} }, {}],
    ["http tarball", {}, { tarball: `http://registry.npmjs.org/${platform}/-/x.tgz` }],
    [
      "sha1 integrity",
      {},
      { integrity: `sha1-${createHash("sha1").update("x").digest("base64")}` },
    ],
    ["integrity 없음", {}, { integrity: undefined }],
  ])("%s는 던진다", async (_name, latest, dist) => {
    await expect(fetchClaudeRelease(claudeRoutes(latest, dist))).rejects.toThrow();
  });

  it("목록 HTTP 오류는 던진다", async () => {
    const fetcher = serve({ [SDK_LATEST]: () => new Response("{}", { status: 500 }) });
    await expect(fetchClaudeRelease(fetcher)).rejects.toThrow();
  });
});

// ───────────────────────── 받기와 풀기 ─────────────────────────

describe("§2 cli-download", () => {
  it("fetchJson은 HTTP 오류를 던진다", async () => {
    await expect(fetchJson("https://x.test/a", serve({}))).rejects.toThrow();
    const ok = serve({ "https://x.test/a": () => Response.json({ a: 1 }) });
    expect(await fetchJson("https://x.test/a", ok)).toEqual({ a: 1 });
  });

  it("해시가 맞으면 파일이 남고 대소문자를 가리지 않는다", async () => {
    const dir = await temporaryDir();
    const file = join(dir, "a.bin");
    const fetcher = serve({ "https://x.test/a": () => new Response("본문") });
    await downloadVerified(
      "https://x.test/a",
      { algorithm: "sha256", hex: hex256("본문").toUpperCase() },
      file,
      "a",
      fetcher,
    );
    expect(await readFile(file, "utf8")).toBe("본문");
  });

  it.each([
    ["해시 불일치", () => new Response("손상")],
    ["HTTP 오류", () => new Response("본문", { status: 404 })],
  ])("%s면 파일을 남기지 않는다", async (_name, route) => {
    const dir = await temporaryDir();
    const file = join(dir, "a.bin");
    const fetcher = serve({ "https://x.test/a": route });
    await expect(
      downloadVerified(
        "https://x.test/a",
        { algorithm: "sha512", hex: hex512("본문") },
        file,
        "a",
        fetcher,
      ),
    ).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  posixOnly("reportedVersion은 --version 출력의 첫 버전을 읽는다", async () => {
    const dir = await temporaryDir();
    const exe = join(dir, "tool.exe");
    await writeFile(exe, script("tool 12.3.4-beta.1 (build 5.6.7)"));
    await chmod(exe, 0o755);
    expect(await reportedVersion(exe)).toBe("12.3.4-beta.1");
    await expect(reportedVersion(join(dir, "없음.exe"))).rejects.toThrow();
  });

  posixOnly("installArchive는 pick이 고른 폴더를 target으로 옮긴다", async () => {
    const archive = await tarball({ "outer/inner/a.txt": "A", "outer/b.txt": "B" });
    const cliDir = join(await temporaryDir(), "clis", "x");
    await mkdir(cliDir, { recursive: true });
    const url = "https://x.test/pkg.tar.gz";
    await installArchive({
      url,
      digest: { algorithm: "sha256", hex: hex256(archive) },
      label: "x",
      cliDir,
      target: join(cliDir, "1.0.0"),
      fetcher: serve({ [url]: () => new Response(archive) }),
      pick: async (extracted) => join(extracted, "outer", "inner"),
    });
    expect(await readdir(cliDir)).toEqual(["1.0.0"]);
    expect(await readFile(join(cliDir, "1.0.0", "a.txt"), "utf8")).toBe("A");
  });

  posixOnly.each(["pick 실패", "해시 불일치"])(
    "installArchive는 %s 때 아무것도 남기지 않는다",
    async (kind) => {
      const archive = await tarball({ "a.txt": "A" });
      const cliDir = join(await temporaryDir(), "clis", "x");
      await mkdir(cliDir, { recursive: true });
      await writeFile(join(cliDir, "current.json"), "{}");
      const url = "https://x.test/pkg.tar.gz";
      const pick = vi.fn(async (extracted: string) => {
        if (kind === "pick 실패") throw new Error("맞지 않음");
        return extracted;
      });
      await expect(
        installArchive({
          url,
          digest: {
            algorithm: "sha256",
            hex: kind === "해시 불일치" ? "0".repeat(64) : hex256(archive),
          },
          label: "x",
          cliDir,
          target: join(cliDir, "1.0.0"),
          fetcher: serve({ [url]: () => new Response(archive) }),
          pick,
        }),
      ).rejects.toThrow();
      if (kind === "해시 불일치") expect(pick).not.toHaveBeenCalled();
      expect(await readdir(cliDir)).toEqual(["current.json"]);
    },
  );
});

// ───────────────────────── Codex 설치 ─────────────────────────

function codexPackage(prefix: string, reported = codexVersion, omit?: string) {
  const files: Record<string, string> = {};
  for (const path of CODEX_REQUIRED) {
    const normal = path.replaceAll("\\", "/");
    if (normal === omit) continue;
    files[`${prefix}${normal}`] = normal.endsWith("codex.exe")
      ? script(`codex-cli ${reported}`)
      : "x";
  }
  return files;
}

async function installCodex(files: Record<string, string>, corrupt = false) {
  const archive = await tarball(files);
  const home = await temporaryDir();
  const versions = new CliVersions(home, CODEX_CLI);
  await mkdir(versions.dir, { recursive: true });
  await writeFile(join(versions.dir, "current.json"), JSON.stringify({ version: "0.170.0" }));
  const release = { version: codexVersion, url: codexUrl, sha256: hex256(archive) };
  const fetcher = serve({
    [codexUrl]: () => new Response(corrupt ? Buffer.from("손상") : archive),
  });
  const result = installCodexRelease(release, versions, fetcher);
  return { versions, result };
}

describe("§4 Codex 설치", () => {
  it("필수 파일 목록은 install-cli.mjs와 같다", () => {
    expect(CODEX_REQUIRED.map((p) => p.replaceAll("\\", "/")).sort()).toEqual(
      [
        "codex-package.json",
        "bin/codex.exe",
        "codex-resources/codex-windows-sandbox-setup.exe",
        "codex-resources/codex-command-runner.exe",
      ].sort(),
    );
  });

  posixOnly.each([
    ["맨 위", ""],
    ["폴더 하나 아래", "codex-package-x86_64-pc-windows-msvc/"],
  ])("%s 배치를 버전 폴더로 옮긴다", async (_name, prefix) => {
    const { versions, result } = await installCodex(codexPackage(prefix));
    await result;
    expect((await readdir(versions.dir)).sort()).toEqual([codexVersion, "current.json"].sort());
    expect(await versions.has(codexVersion)).toBe(true);
    for (const path of CODEX_REQUIRED) {
      expect((await stat(join(versions.dir, codexVersion, ...path.split(/[\\/]/)))).isFile()).toBe(
        true,
      );
    }
  });

  posixOnly.each([
    ["해시 불일치", codexPackage(""), true],
    [
      "필수 파일 빠짐",
      codexPackage("", codexVersion, "codex-resources/codex-command-runner.exe"),
      false,
    ],
    ["codex-package.json 없음", codexPackage("p/", codexVersion, "codex-package.json"), false],
    ["두 단계 아래", codexPackage("a/b/"), false],
    ["밝힌 버전이 다름", codexPackage("", "0.179.0"), false],
  ] as const)("%s면 던지고 아무것도 남기지 않는다", async (_name, files, corrupt) => {
    const { versions, result } = await installCodex(files, corrupt);
    await expect(result).rejects.toThrow();
    expect(await listOrEmpty(versions.dir)).toEqual(["current.json"]);
  });
});

// ───────────────────────── Claude 설치 ─────────────────────────

async function installClaude(files: Record<string, string>, version = "2.1.400", corrupt = false) {
  const archive = await tarball(files);
  const home = await temporaryDir();
  const versions = new CliVersions(home, CLAUDE_CLI);
  await mkdir(versions.dir, { recursive: true });
  await writeFile(join(versions.dir, "current.json"), JSON.stringify({ version: "2.1.330" }));
  const release = { version, url: claudeUrl, sha512: hex512(archive) };
  const fetcher = serve({
    [claudeUrl]: () => new Response(corrupt ? Buffer.from("손상") : archive),
  });
  return { versions, result: installClaudeRelease(release, versions, fetcher) };
}

describe("§5 Claude 설치", () => {
  posixOnly("package/claude.exe를 버전 폴더에 넣는다", async () => {
    const { versions, result } = await installClaude({
      "package/claude.exe": script("2.1.400 (Claude Code)"),
      "package/package.json": "{}",
    });
    await result;
    expect((await readdir(versions.dir)).sort()).toEqual(["2.1.400", "current.json"]);
    expect(await versions.has("2.1.400")).toBe(true);
  });

  posixOnly.each([
    ["해시 불일치", { "package/claude.exe": script("2.1.400 (Claude Code)") }, true],
    ["밝힌 버전이 다름", { "package/claude.exe": script("2.1.399 (Claude Code)") }, false],
    ["claude.exe 없음", { "package/package.json": "{}" }, false],
  ] as const)("%s면 던지고 아무것도 남기지 않는다", async (_name, files, corrupt) => {
    const { versions, result } = await installClaude({ ...files }, "2.1.400", corrupt);
    await expect(result).rejects.toThrow();
    expect(await listOrEmpty(versions.dir)).toEqual(["current.json"]);
  });
});
