import { execFileSync } from "node:child_process";
import { mkdir, open, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, parse } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sensitiveReason } from "../src/approval/sensitive-folders.js";
import { mergeGrants } from "../src/engine/grants.js";
import { AgyDriver, protectedPaths } from "../src/engine/local/agy/driver.js";
import { HOOK_FILE } from "../src/engine/local/agy/worker-home.js";
import { findGitDirs } from "../src/engine/local/agy/workspace.js";
import type { TurnOutcome, WorkerDriver } from "../src/engine/local/driver.js";
import { JobStore } from "../src/engine/local/job-store.js";
import { LocalEngine } from "../src/engine/local/local-engine.js";
import { runJob } from "../src/engine/local/runner.js";
import { PaseoEngine } from "../src/engine/paseo/paseo-engine.js";
import { RouterEngine } from "../src/engine/router.js";
import type { Grants } from "../src/engine/types.js";
import { FakeEngine } from "./fake-engine.js";
import { connectTools, temporaryDir } from "./m2-fixtures.js";

let root: string;
let cwd: string;
let extra: string;
let companyHome: string;

beforeEach(async () => {
  root = await realpath(await temporaryDir());
  cwd = join(root, "project");
  extra = join(root, "other");
  companyHome = join(root, "company");
  for (const dir of [cwd, extra, companyHome]) await mkdir(dir);
});

describe("approve", () => {
  let engine: FakeEngine;
  let call: Awaited<ReturnType<typeof connectTools>>;
  let job_id: string;

  beforeEach(async () => {
    engine = new FakeEngine();
    engine.providers.add("gemini");
    const started = await engine.start({
      provider: "gemini",
      cwd,
      prompt: "시작",
      network: { domains: [] },
    });
    job_id = started.jobId;
    engine.finish(job_id, "완료");
    call = await connectTools(engine, { companyHome });
  });

  it("reports null edits for a Paseo job", async () => {
    const { jobId } = await engine.start({
      provider: "claude",
      cwd,
      prompt: "test",
      network: { domains: [] },
    });
    expect(await call("status", { job_id: jobId })).toMatchObject({
      isError: false,
      data: { edited: null },
    });
  });

  it("passes real paths, normalized domains and text to grant", async () => {
    const link = join(cwd, "link");
    await symlink(extra, link, process.platform === "win32" ? "junction" : "dir");
    const response = await call("approve", {
      job_id,
      text: "다시 읽기",
      folders: [{ path: link, access: "read" }],
      domains: ["EXAMPLE.org"],
    });
    const grants = { folders: [{ path: extra, access: "read" }], domains: ["example.org"] };
    expect(engine.grantCalls).toEqual([
      { jobId: job_id, grants, text: expect.stringContaining("다시 읽기") },
    ]);
    expect(response).toMatchObject({ isError: false, data: { job_id, state: "running", grants } });
  });

  it("rejects empty grants, invalid folders and malformed domains before grant", async () => {
    const file = join(root, "file");
    await writeFile(file, "");
    for (const args of [
      {},
      { folders: [], domains: [] },
      ...["relative", join(root, "missing"), file].map((path) => ({
        folders: [{ path, access: "write" }],
      })),
    ]) {
      expect(await call("approve", { job_id, ...args })).toMatchObject({
        isError: true,
        data: { error: "invalid_input" },
      });
    }
    expect(await call("approve", { job_id, domains: ["https://example.org"] })).toMatchObject({
      isError: true,
      data: { error: "invalid_network" },
    });
    const folders = Array.from({ length: 11 }, () => ({ path: extra, access: "read" }));
    expect((await call("approve", { job_id, folders })).isError).toBe(true);
    expect(engine.grantCalls).toEqual([]);
  });

  it("requires confirmation for a drive or home before sending any grants", async () => {
    for (const path of [parse(root).root, homedir()]) {
      const args = { job_id, folders: [{ path, access: "read" }], domains: ["example.org"] };
      expect(await call("approve", args)).toMatchObject({
        isError: true,
        data: { error: "confirmation_required" },
      });
    }
    expect(engine.grantCalls).toEqual([]);
    expect(
      (
        await call("approve", {
          job_id,
          folders: [{ path: homedir(), access: "read" }],
          confirmed_by_user: true,
        })
      ).isError,
    ).toBe(false);
    expect(engine.grantCalls).toHaveLength(1);
  });

  it("recognizes credential directories, their contents and ancestors", () => {
    const home = join(root, "user");
    for (const name of [
      ".ssh",
      ".aws",
      ".codex",
      ".claude",
      ".gemini",
      ".vocaloid-company",
      "AppData/Local/Google/Chrome/User Data",
    ]) {
      const path = join(home, name);
      expect(sensitiveReason(path, home), path).toBeTruthy();
      expect(sensitiveReason(join(path, "child"), home), path).toBeTruthy();
    }
    for (const path of [root, home, join(home, "AppData", "Local")]) {
      expect(sensitiveReason(path, home), path).toBeTruthy();
    }
    expect(sensitiveReason(join(home, "projects"), home)).toBeNull();
  });

  it.each(["codex", "claude"])("rejects %s jobs without contacting Paseo", async (provider) => {
    const router = new RouterEngine({
      local: engine,
      localProviders: ["gemini"],
      fallback: new PaseoEngine({ url: "ws://127.0.0.1:1/ws" }),
    });
    const tools = await connectTools(router, { companyHome });
    expect(
      await tools("approve", { job_id: `${provider}-job`, domains: ["example.org"] }),
    ).toMatchObject({
      isError: true,
      data: { error: "invalid_input" },
    });
    expect(engine.grantCalls).toEqual([]);
  });
});

it("merges by path and domain, retaining the strongest access", () => {
  const merged = mergeGrants(
    {
      folders: [
        { path: cwd, access: "read" },
        { path: extra, access: "write" },
      ],
      domains: ["a.org"],
    },
    {
      folders: [
        { path: cwd, access: "write" },
        { path: extra, access: "read" },
      ],
      domains: ["a.org", "b.org"],
    },
  );
  expect(merged.folders).toHaveLength(2);
  expect(merged.folders).toEqual(
    expect.arrayContaining([cwd, extra].map((path) => ({ path, access: "write" }))),
  );
  expect(merged.domains.sort()).toEqual(["a.org", "b.org"]);
});

describe("approval across turns", () => {
  const initial = { domains: ["a.org"], folders: [] };
  const done: TurnOutcome = {
    outcome: "done",
    text: "완료",
    conversationId: "same",
    refusals: [],
    error: null,
  };
  let store: JobStore;
  let engine: LocalEngine;
  let driver: WorkerDriver;
  let call: Awaited<ReturnType<typeof connectTools>>;
  let job_id: string;
  let added: Grants;

  function run() {
    return runJob(store, job_id, [driver]);
  }

  beforeEach(async () => {
    store = new JobStore(companyHome);
    driver = {
      provider: "gemini",
      liveSteer: false,
      check: async () => ({ ok: true, version: "1.5.0" }),
      checkMode: () => ({ ok: true, mode: "sandbox" }),
      checkWorkspace: async () => null,
      checkGrants: vi.fn<WorkerDriver["checkGrants"]>().mockResolvedValue(null),
      runTurn: vi.fn<WorkerDriver["runTurn"]>().mockResolvedValue(done),
    };
    // 실행기를 직접 시작해 승인과 턴 시작 사이의 inbox를 검사한다.
    engine = new LocalEngine({ store, drivers: [driver], spawnRunner: vi.fn() });
    call = await connectTools(engine, { companyHome });
    job_id = (
      await engine.start({
        provider: "gemini",
        cwd,
        network: { domains: initial.domains },
        prompt: "시작",
      })
    ).jobId;
    added = { folders: [{ path: extra, access: "write" }], domains: ["b.org"] };
  });

  it("rejects a grant while the first instruction is pending", async () => {
    expect(await call("approve", { job_id, ...added })).toMatchObject({
      isError: true,
      data: { error: "invalid_input" },
    });
    expect(await store.inbox(job_id)).toHaveLength(1);
  });

  it("resumes the same conversation and retains grants and edits on steer", async () => {
    const first = join(cwd, "first.txt");
    const second = join(extra, "second.txt");
    vi.mocked(driver.runTurn)
      .mockResolvedValueOnce({ ...done, edited: [first] })
      .mockResolvedValueOnce({ ...done, edited: [second] });
    await run();
    const grants = { folders: added.folders, domains: ["a.org", "b.org"] };
    expect(await call("approve", { job_id, ...added, text: "이어서" })).toMatchObject({
      isError: false,
      data: { job_id, state: "running", grants },
    });
    const inbox = await store.inbox(job_id);
    expect(inbox).toHaveLength(1);
    const name = inbox[0]?.name ?? "";
    expect(await store.readPrompt(job_id, name)).toContain("이어서");
    expect(await store.readGrants(job_id, name)).toMatchObject({
      folders: added.folders,
      domains: expect.arrayContaining(["b.org"]),
    });
    await run();
    expect(await store.readState(job_id)).toMatchObject({ grants });
    await engine.steer(job_id, "다음");
    await run();
    expect(vi.mocked(driver.runTurn).mock.calls.map(([turn]) => turn)).toMatchObject([
      { grants: initial },
      { prompt: expect.stringContaining("이어서"), conversationId: "same", grants },
      { prompt: "다음", conversationId: "same", grants },
    ]);
    expect(await call("status", { job_id })).toMatchObject({
      data: { grants, edited: [first, second] },
    });
  });

  it("discards the pending grant with its cancelled instruction", async () => {
    await run();
    await engine.grant(job_id, added, "버릴 지시");
    await store.addCancel(job_id);
    await store.addPrompt(job_id, "다음");
    await run();
    expect(vi.mocked(driver.runTurn).mock.calls.map(([turn]) => turn)).toMatchObject([
      { prompt: "시작" },
      { prompt: "다음", grants: initial },
    ]);
    expect(await engine.status(job_id)).toMatchObject({ grants: initial });
  });

  it("checks grants before enqueueing and rechecks at turn start", async () => {
    await run();
    vi.mocked(driver.checkGrants).mockResolvedValueOnce("denied");
    await expect(engine.grant(job_id, added, "거절")).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(await store.inbox(job_id)).toEqual([]);
    await engine.grant(job_id, added, "재검사");
    const agy = new AgyDriver(companyHome);
    vi.spyOn(agy, "checkWorkspace").mockResolvedValue(null);
    const recheck = vi.spyOn(agy, "checkGrants").mockResolvedValue("denied");
    await runJob(store, job_id, [agy]);
    expect(recheck).toHaveBeenCalledWith(expect.objectContaining({ folders: added.folders }));
    expect(await engine.status(job_id)).toMatchObject({
      state: "failed",
      error: expect.stringContaining("denied"),
    });
  });

  it("opens this repository itself, leaving the server code to the write rules", async () => {
    await run();
    // 설정 폴더가 저장소 안에 있으면 그 검사로 거절되므로 따로 둔다.
    const agy = new AgyDriver(join(dirname(process.cwd()), "separate-company-home"));
    driver.checkGrants = agy.checkGrants.bind(agy);
    expect(
      await call("approve", {
        job_id,
        confirmed_by_user: true,
        folders: [{ path: process.cwd(), access: "write" }],
      }),
    ).toMatchObject({ isError: false });
    expect(await store.inbox(job_id)).toHaveLength(1);
  });

  it("protects the company home and server code even with confirmation", async () => {
    await run();
    const agy = new AgyDriver(companyHome);
    driver.checkGrants = agy.checkGrants.bind(agy);
    const child = join(companyHome, "private");
    await mkdir(child);
    for (const path of [companyHome, child, root, join(process.cwd(), "src", "engine")]) {
      const args = { job_id, confirmed_by_user: true };
      expect(
        await call("approve", { ...args, folders: [{ path, access: "write" }] }),
        path,
      ).toMatchObject({
        isError: true,
        data: { error: "invalid_input" },
      });
      expect(
        await agy.checkGrants({ folders: [{ path, access: "read" }], domains: [] }),
      ).toBeNull();
    }
    expect(await store.inbox(job_id)).toEqual([]);
  });
});

it("protects .git in the work folder and in folders opened for writing, not in read-only ones", async () => {
  const readOnly = join(root, "read-only");
  for (const dir of [cwd, extra, readOnly]) await mkdir(join(dir, ".git"), { recursive: true });
  const folders: Grants["folders"] = [
    { path: extra, access: "write" },
    { path: readOnly, access: "read" },
  ];
  const paths = await protectedPaths(cwd, { folders, domains: [] });
  expect(paths.sort()).toEqual([join(cwd, ".git"), join(extra, ".git")].sort());
});

it("finds .git through depth three and skips node_modules", async () => {
  const expected = ["", "a", "a/b"].map((dir) => join(cwd, dir, ".git"));
  for (const path of [...expected, join(cwd, "node_modules", "pkg", ".git")]) {
    await mkdir(path, { recursive: true });
  }
  expect((await findGitDirs(cwd)).sort()).toEqual(expected.sort());
});

it("the hook denies .git writes and logs only permitted writes as absolute JSON paths", async () => {
  const hook = join(root, "hook.cjs");
  const edits = join(root, "edits.jsonl");
  await writeFile(hook, HOOK_FILE);
  await writeFile(edits, "");
  async function request(path: string, read = false) {
    const toolCall = read
      ? { name: "view_file", args: { AbsolutePath: path } }
      : { name: "write_to_file", args: { TargetFile: path } };
    const input = join(root, "input.json");
    const output = join(root, "output.json");
    await writeFile(input, JSON.stringify({ cwd, toolCall }));
    const stdin = await open(input, "r");
    const stdout = await open(output, "w");
    try {
      execFileSync(process.execPath, [hook], {
        cwd,
        windowsHide: true,
        stdio: [stdin.fd, stdout.fd, "inherit"],
        env: {
          ...process.env,
          VC_REFUSALS: join(root, "refusals"),
          VC_EDITS: edits,
          VC_GRANTS: JSON.stringify({ folders: [{ path: extra, access: "write" }], domains: [] }),
        },
      });
    } finally {
      await stdin.close();
      await stdout.close();
    }
    return JSON.parse(await readFile(output, "utf8"));
  }

  for (const path of [
    join(cwd, ".git", "config"),
    join(extra, "repo", ".git", "hooks", "pre-commit"),
  ]) {
    expect(await request(path)).toMatchObject({
      decision: "deny",
      reason: expect.stringMatching(/\S/),
    });
  }
  const other = join(extra, "가 나.txt");
  expect(await request(".gitignore")).toEqual({});
  expect(await request(other)).toEqual({});
  expect(await request(other, true)).toEqual({});
  const lines = (await readFile(edits, "utf8")).trim().split(/\r?\n/);
  expect(lines.map((line) => JSON.parse(line))).toEqual([join(cwd, ".gitignore"), other]);
});
