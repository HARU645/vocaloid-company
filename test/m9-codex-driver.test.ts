// M9 명세 6절의 검사와 잠금 설정.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lockdownMismatch, threadSettings } from "../src/engine/local/codex/lockdown.js";
import type { ThreadResponse, ThreadSettings } from "../src/engine/local/codex/protocol.js";
import type { Grants } from "../src/engine/types.js";
import { codexWorld, noGrants, turnHarness, VERSION } from "./m9-codex-fixtures.js";

describe("CodexDriver의 검사", () => {
  it("설치와 로그인이 있으면 새 작업이 쓸 버전을 돌려준다", async () => {
    const world = await codexWorld();
    expect(await world.driver.check()).toEqual({ ok: true, version: VERSION });
  });

  it("버전이 없으면 설치 명령을 안내한다", async () => {
    const world = await codexWorld();
    await rm(join(world.home, "clis"), { recursive: true });
    expect(await world.driver.check()).toEqual({
      ok: false,
      reason: expect.stringContaining("npm run install:codex"),
    });
  });

  it("auth.json이 없으면 로그인을 안내한다", async () => {
    const world = await codexWorld();
    await rm(join(world.workerHome, "auth.json"));
    expect(await world.driver.check()).toEqual({
      ok: false,
      reason: expect.stringMatching(/login|로그인/),
    });
  });

  it("모드는 생략과 auto만 받는다", async () => {
    const { driver } = await codexWorld();
    expect(driver.checkMode()).toEqual({ ok: true, mode: "auto" });
    expect(driver.checkMode("auto")).toEqual({ ok: true, mode: "auto" });
    for (const mode of ["auto-review", "full-access", "danger-full-access", "bypassPermissions"]) {
      expect(driver.checkMode(mode), mode).toMatchObject({ ok: false });
    }
    expect(driver.checkMode("never")).toEqual({
      ok: false,
      reason: expect.stringContaining("auto"),
    });
  });

  it("도메인은 열지 않고 claude나 gemini에 맡기라고 안내한다", async () => {
    const { driver } = await codexWorld();
    const reason = await driver.checkGrants({ folders: [], domains: ["example.org"] });
    expect(reason).toMatch(/claude/i);
    expect(reason).toMatch(/gemini/i);
  });

  it("이 서버의 설정 폴더는 쓰기로 열지 않고, 보통 폴더는 연다", async () => {
    const world = await codexWorld();
    const extra = join(world.root, "extra");
    await mkdir(extra);
    const open = (path: string, access: "read" | "write"): Grants => ({
      folders: [{ path, access }],
      domains: [],
    });
    expect(await world.driver.checkGrants(open(world.home, "write"))).not.toBeNull();
    expect(await world.driver.checkGrants(open(world.workerHome, "write"))).not.toBeNull();
    expect(await world.driver.checkGrants(open(extra, "write"))).toBeNull();
    expect(await world.driver.checkGrants(open(world.home, "read"))).toBeNull();
  });

  it("설정 폴더를 품거나 그 안에 있는 작업 폴더는 거절한다", async () => {
    const world = await codexWorld();
    expect(await world.driver.checkWorkspace(world.root)).not.toBeNull();
    expect(await world.driver.checkWorkspace(world.workerHome)).not.toBeNull();
    expect(await world.driver.checkWorkspace(world.cwd)).toBeNull();
  });

  describe("runTurn은 턴마다 다시 검사하고, 걸리면 띄우지 않는다", () => {
    async function refused(
      break_: (world: Awaited<ReturnType<typeof codexWorld>>) => Promise<Grants | undefined>,
    ) {
      const world = await codexWorld();
      await world.scenario({});
      const grants = (await break_(world)) ?? noGrants;
      const { input } = turnHarness(world.job, { grants });
      const outcome = await world.driver.runTurn(input);
      expect(outcome).toMatchObject({ outcome: "failed", error: expect.stringMatching(/\S/) });
      expect(world.launches).toHaveLength(0);
    }

    it("작업 폴더가 없어짐", () =>
      refused(async (world) => {
        await rm(world.cwd, { recursive: true });
        return undefined;
      }));

    it("로그인 파일이 없어짐", () =>
      refused(async (world) => {
        await rm(join(world.workerHome, "auth.json"));
        return undefined;
      }));

    it("실행 파일이 없어짐", () =>
      refused(async (world) => {
        await rm(world.exe);
        return undefined;
      }));

    it("도메인이 열려 있음", () =>
      refused(async () => ({ folders: [], domains: ["example.org"] })));

    it("설정 폴더를 쓰기로 열어 둠", () =>
      refused(async (world) => ({
        folders: [{ path: world.home, access: "write" }],
        domains: [],
      })));
  });

  it("작업을 맡길 때의 버전이 남아 있으면 그 실행 파일을 쓴다", { timeout: 20_000 }, async () => {
    const world = await codexWorld();
    const newer = join(world.home, "clis", "codex", "2.0.0", "bin");
    await mkdir(newer, { recursive: true });
    await writeFile(join(newer, "codex.exe"), "");
    await writeFile(
      join(world.home, "clis", "codex", "current.json"),
      JSON.stringify({ version: "2.0.0" }),
    );
    await world.scenario({ errors: { initialize: { code: -32600, message: "stop here" } } });
    await world.driver.runTurn(turnHarness(world.job).input);
    expect(world.launches.map(({ exe }) => exe)).toEqual([world.exe]);
  });
});

const write = process.platform === "win32" ? "D:\\extra\\Write" : "/extra/Write";
const read = process.platform === "win32" ? "D:\\extra\\Read" : "/extra/Read";

describe("Codex 잠금 설정", () => {
  const grants: Grants = {
    folders: [
      { path: write, access: "write" },
      { path: read, access: "read" },
    ],
    domains: [],
  };

  it("모든 값을 채우고 writable_roots에는 쓰기로 연 폴더만 넣는다", async () => {
    const { job } = await codexWorld();
    expect(threadSettings(job, "gpt-6.2-sol", grants)).toEqual({
      cwd: job.cwd,
      model: "gpt-6.2-sol",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
      config: {
        web_search: "disabled",
        features: { plugins: false, apps: false },
        sandbox_workspace_write: {
          network_access: false,
          writable_roots: [write],
          exclude_tmpdir_env_var: false,
          exclude_slash_tmp: false,
        },
      },
      developerInstructions: "역할 지시문",
    });
  });

  it("역할 지시문이 없으면 developerInstructions를 넣지 않는다", async () => {
    const { job } = await codexWorld();
    const settings = threadSettings({ ...job, systemPrompt: null }, "gpt-6.2-sol", noGrants);
    expect(JSON.parse(JSON.stringify(settings))).not.toHaveProperty("developerInstructions");
  });

  async function requested(): Promise<ThreadSettings> {
    const { job } = await codexWorld();
    return threadSettings(job, "gpt-6.2-sol", grants);
  }
  const applied: ThreadResponse = {
    thread: { id: "thr-1" },
    model: "gpt-6.2-sol",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: { type: "workspaceWrite", writableRoots: [write], networkAccess: false },
  };
  const sandbox = (fields: object) => ({ sandbox: { ...applied.sandbox, ...fields } });

  it("적용된 값이 요청과 같으면 null이다", async () => {
    expect(lockdownMismatch(await requested(), applied)).toBeNull();
  });

  it.each([
    ["승인 정책이 never", { approvalPolicy: "never" }],
    ["승인 정책이 객체", { approvalPolicy: { granular: {} } }],
    ["승인 정책이 빠짐", { approvalPolicy: undefined }],
    ["승인자가 auto_review", { approvalsReviewer: "auto_review" }],
    ["모델이 다름", { model: "gpt-6.3-astra" }],
    ["샌드박스가 readOnly", sandbox({ type: "readOnly" })],
    ["샌드박스가 dangerFullAccess", sandbox({ type: "dangerFullAccess" })],
    ["네트워크가 켜짐", sandbox({ networkAccess: true })],
    ["네트워크 값이 빠짐", sandbox({ networkAccess: undefined })],
    ["네트워크 값이 문자열", sandbox({ networkAccess: "restricted" })],
    ["쓰기 폴더가 더 있음", sandbox({ writableRoots: [write, read] })],
    ["쓰기 폴더가 없음", sandbox({ writableRoots: [] })],
    ["쓰기 폴더 칸이 빠짐", sandbox({ writableRoots: undefined })],
  ])("%s: 다르다고 알린다", async (_, change) => {
    const response = { ...applied, ...change } as ThreadResponse;
    expect(lockdownMismatch(await requested(), response)).toEqual(expect.any(String));
  });

  it("쓰기 폴더의 순서는 보지 않는다", async () => {
    const { job } = await codexWorld();
    const two: Grants = {
      folders: [
        { path: write, access: "write" },
        { path: read, access: "write" },
      ],
      domains: [],
    };
    expect(
      lockdownMismatch(threadSettings(job, "gpt-6.2-sol", two), {
        ...applied,
        ...sandbox({ writableRoots: [read, write] }),
      }),
    ).toBeNull();
  });

  it("쓰기 폴더의 대소문자는 Windows에서만 무시한다", async () => {
    const mismatch = lockdownMismatch(await requested(), {
      ...applied,
      ...sandbox({ writableRoots: [write.toUpperCase()] }),
    });
    if (process.platform === "win32") expect(mismatch).toBeNull();
    else expect(mismatch).not.toBeNull();
  });
});
