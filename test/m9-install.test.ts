import { execFile } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { CliVersions } from "../src/engine/local/cli-versions.js";
import { temporaryDir } from "./m2-fixtures.js";

// 가짜 CLI로 node 실행 파일을 복사해 쓴다. --version이 "v22.x.y"를 내고 Windows에서도 exe로 돈다.
const VERSION = process.versions.node;
const script = join(process.cwd(), "scripts", "install-cli.mjs");
const EXE = { agy: "agy.exe", claude: "claude.exe", codex: join("bin", "codex.exe") };
type Cli = keyof typeof EXE;
const HELPERS = [
  "codex-package.json",
  join("codex-resources", "codex-windows-sandbox-setup.exe"),
  join("codex-resources", "codex-command-runner.exe"),
  join("codex-path", "rg.exe"),
];

async function place(path: string, content?: string) {
  await mkdir(dirname(path), { recursive: true });
  if (content === undefined) await copyFile(process.execPath, path);
  else await writeFile(path, content);
}

async function fixture() {
  const root = await temporaryDir();
  const home = join(root, "company");
  const versions = (cli: Cli) => new CliVersions(home, { name: cli, exe: EXE[cli] });
  /** codex는 배포 폴더, 나머지는 실행 파일 하나 */
  async function source(cli: Cli, omit?: string, content?: string) {
    const dir = join(root, "source", cli);
    if (cli !== "codex") {
      const file = join(dir, EXE[cli]);
      await place(file, content);
      return file;
    }
    await place(join(dir, EXE.codex), content);
    for (const helper of HELPERS) {
      if (helper !== omit) await place(join(dir, helper), "helper");
    }
    return dir;
  }
  function install(args: string[], override: NodeJS.ProcessEnv = { VOCALOID_HOME: home }) {
    // 원본 인자를 무시하는 구현이어도 진짜 설치본과 진짜 홈에 닿지 않게 한다.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      USERPROFILE: root,
      HOME: root,
      LOCALAPPDATA: join(root, "local"),
    };
    delete env.VOCALOID_HOME;
    Object.assign(env, override);
    return new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [script, ...args],
        { env, windowsHide: true },
        (error, _stdout, stderr) => {
          resolve({ code: error ? Number(error.code ?? 1) : 0, stderr });
        },
      );
    });
  }
  return { root, home, versions, source, install };
}

describe("install-cli", () => {
  it.each(["agy", "claude", "codex"] as const)(
    "installs %s into its version folder and makes it current",
    async (cli) => {
      const f = await fixture();
      const result = await f.install([cli, await f.source(cli)]);
      expect(result, result.stderr).toMatchObject({ code: 0 });
      const versions = f.versions(cli);
      expect(await versions.current()).toMatchObject({ version: VERSION });
      expect((await readdir(versions.dir)).sort()).toEqual([VERSION, "current.json"].sort());
      if (cli === "codex") {
        for (const helper of HELPERS) {
          expect(await readFile(join(versions.dir, VERSION, helper), "utf8"), helper).toBe(
            "helper",
          );
        }
      }
    },
    60_000,
  );

  it("uses the default home under the user folder without VOCALOID_HOME", async () => {
    const f = await fixture();
    const result = await f.install(["claude", await f.source("claude")], {});
    expect(result, result.stderr).toMatchObject({ code: 0 });
    const versions = new CliVersions(join(f.root, ".vocaloid-company"), {
      name: "claude",
      exe: EXE.claude,
    });
    expect(await versions.current()).toMatchObject({ version: VERSION });
  }, 60_000);

  it("keeps an installed version folder and only points current at it", async () => {
    const f = await fixture();
    const source = await f.source("claude");
    expect(await f.install(["claude", source])).toMatchObject({ code: 0 });
    const versions = f.versions("claude");
    const marker = join(versions.dir, VERSION, "in-use");
    await writeFile(marker, "도는 작업이 쓰는 폴더");
    await place(versions.exePath("1.0.0"), "old");
    await versions.setCurrent({ version: "1.0.0" });
    const result = await f.install(["claude", source]);
    expect(result, result.stderr).toMatchObject({ code: 0 });
    expect(await versions.current()).toMatchObject({ version: VERSION });
    expect(await readFile(marker, "utf8")).toBe("도는 작업이 쓰는 폴더");
    expect((await readdir(versions.dir)).sort()).toEqual(["1.0.0", VERSION, "current.json"].sort());
  }, 60_000);

  async function keepsCurrent(f: Awaited<ReturnType<typeof fixture>>, cli: Cli, source: string) {
    const versions = f.versions(cli);
    await place(versions.exePath("1.0.0"), "old");
    await versions.setCurrent({ version: "1.0.0" });
    const before = await readFile(join(versions.dir, "current.json"), "utf8");
    const result = await f.install([cli, source]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/\S/);
    expect(result.stderr).not.toContain("구현되지 않음");
    expect(await readFile(join(versions.dir, "current.json"), "utf8")).toBe(before);
    expect((await readdir(versions.dir)).sort()).toEqual(["1.0.0", "current.json"]);
  }

  it.each(HELPERS.slice(0, 2))(
    "refuses a codex folder without %s",
    async (omit) => {
      const f = await fixture();
      await keepsCurrent(f, "codex", await f.source("codex", omit));
    },
    60_000,
  );

  it("leaves current alone when the copy cannot report a version", async () => {
    const f = await fixture();
    await keepsCurrent(f, "claude", await f.source("claude", undefined, "실행 파일이 아님"));
  }, 60_000);

  it("fails on a missing source without touching current", async () => {
    const f = await fixture();
    await keepsCurrent(f, "agy", join(f.root, "nowhere", "agy.exe"));
  }, 60_000);

  it("rejects an unknown CLI name", async () => {
    const f = await fixture();
    const result = await f.install(["cursor", await f.source("claude")]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).not.toContain("구현되지 않음");
  }, 60_000);

  it.each([
    ["codex", EXE.codex],
    ["codex", "codex-package.json"],
    ["codex", join("codex-resources", "codex-windows-sandbox-setup.exe")],
    ["codex", join("codex-resources", "codex-command-runner.exe")],
    ["claude", EXE.claude],
    ["agy", EXE.agy],
  ] as const)(
    "replaces an installed %s version that lost %s",
    async (cli, lost) => {
      const f = await fixture();
      const source = await f.source(cli);
      expect(await f.install([cli, source])).toMatchObject({ code: 0 });
      const versions = f.versions(cli);
      const file = join(versions.dir, VERSION, lost);
      const original = await readFile(file);
      await rm(file);
      const result = await f.install([cli, source]);
      expect(result, result.stderr).toMatchObject({ code: 0 });
      expect((await readFile(file)).equals(original)).toBe(true);
      expect(await versions.current()).toMatchObject({ version: VERSION });
      expect((await readdir(versions.dir)).sort()).toEqual([VERSION, "current.json"].sort());
    },
    60_000,
  );

  it("keeps blocked and previous when the same version is installed again", async () => {
    const f = await fixture();
    const source = await f.source("claude");
    expect(await f.install(["claude", source])).toMatchObject({ code: 0 });
    const versions = f.versions("claude");
    const current = { version: VERSION, previous: "1.0.0", blocked: "격리가 풀린 것을 봤습니다" };
    await versions.setCurrent(current);
    const result = await f.install(["claude", source]);
    expect(result, result.stderr).toMatchObject({ code: 0 });
    expect(await versions.current()).toEqual(current);
  }, 60_000);

  it.each(["agy", "codex", "claude"])("npm run install:%s calls the shared script", async (cli) => {
    const manifest = JSON.parse(await readFile("package.json", "utf8"));
    expect(manifest.scripts[`install:${cli}`]).toBe(`node scripts/install-cli.mjs ${cli}`);
  });
});
