import { promises as fs } from "node:fs";
import { mkdir, readdir, rename, rmdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { AgyDriver } from "../src/engine/local/agy/driver.js";
import { holdConfigDirs } from "../src/engine/local/agy/workspace.js";
import type { TurnOutcome, WorkerDriver } from "../src/engine/local/driver.js";
import { JobStore, resolveCompanyHome } from "../src/engine/local/job-store.js";
import { LocalEngine } from "../src/engine/local/local-engine.js";
import { acquireLock } from "../src/engine/local/lock.js";
import { runJob } from "../src/engine/local/runner.js";
import { EngineError } from "../src/engine/types.js";
import { connectTools, temporaryDir } from "./m2-fixtures.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, rename: vi.fn(original.rename) };
});

const success: TurnOutcome = {
  outcome: "done",
  conversationId: null,
  text: "```findings\n[]\n```",
  error: null,
  refusals: [],
};

let cwd: string;
let store: JobStore;
let engine: LocalEngine;
let driver: WorkerDriver;
const spawnRunner = vi.fn<(id: string) => void>();

beforeEach(async () => {
  const root = await temporaryDir();
  cwd = join(root, "project");
  await mkdir(cwd);
  store = new JobStore(join(root, "company"));
  driver = {
    provider: "gemini",
    liveSteer: false,
    usageReader: () => () => null,
    check: async () => ({ ok: true, version: "1.5.0" }),
    checkMode: () => ({ ok: true, mode: "sandbox" }),
    checkWorkspace: async () => null,
    checkGrants: async () => null,
    runTurn: vi.fn<WorkerDriver["runTurn"]>().mockResolvedValue(success),
  };
  spawnRunner.mockReset();
  engine = new LocalEngine({ store, drivers: [driver], spawnRunner });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(rename).mockReset();
});

async function start() {
  const { jobId } = await engine.start({
    provider: "gemini",
    cwd,
    prompt: "첫 지시",
    network: { domains: [] },
  });
  return jobId;
}

async function finished() {
  const id = await start();
  await runJob(store, id, [driver]);
  return id;
}

describe("job removal", () => {
  it("restores the original directory with a prompt arriving during removal", async () => {
    const id = await finished();
    expect(await store.inbox(id)).toEqual([]);
    // 빈 inbox를 확인한 뒤 폴더 이름을 바꾸기 직전에 다른 서버가 지시를 넣는다.
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      await store.addPrompt(id, "새 지시");
      await fs.rename(from, to);
    });
    await store.remove(id);
    expect(await readdir(store.jobsDir)).toEqual([id]);
    expect(await store.readJob(id)).toMatchObject({ id });
    const entries = await store.inbox(id);
    expect(entries).toMatchObject([{ kind: "prompt" }]);
    const [entry] = entries;
    assert.isDefined(entry);
    expect(await store.readPrompt(id, entry.name)).toBe("새 지시");
  });

  it("leaves no directory behind and rejects steer after deletion", async () => {
    const id = await finished();
    await store.remove(id);
    expect(await readdir(store.jobsDir)).toEqual([]);
    await expect(engine.steer(id, "추가")).rejects.toMatchObject({ code: "job_not_found" });
  });

  it("reports job_not_found when removal wins the race with a steer write", async () => {
    const id = await finished();
    const add = store.addPrompt.bind(store);
    vi.spyOn(store, "addPrompt").mockImplementationOnce(async (jobId, text) => {
      await store.remove(jobId);
      return add(jobId, text);
    });
    await expect(engine.steer(id, "추가")).rejects.toMatchObject({ code: "job_not_found" });
    expect(await readdir(store.jobsDir)).toEqual([]);
  });

  it("keeps an expired finished job locked during start, then removes it once unlocked", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const id = await finished();
    vi.advanceTimersByTime(30 * 86_400_000 + 1);
    const lock = await acquireLock(id);
    assert.isNotNull(lock);
    try {
      await start();
      expect(await store.readState(id)).toMatchObject({ state: "done", text: success.text });
    } finally {
      await lock.release();
    }
    await start();
    expect(await store.readJob(id)).toBeNull();
  });
});

describe("runner recovery", () => {
  it("persists onConversation before the progress timer and resumes after a crash", async () => {
    const id = await start();
    // 가짜 시계가 멈춰 있으면 Windows의 파일 재시도(setTimeout)도 멈춘다.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(driver.runTurn).mockImplementationOnce(async (input) => {
      input.onProgress({ lastTool: "read_file", toolCalls: 1, lastActivityAt: null });
      input.onConversation("session-1");
      await paused;
      return success;
    });
    // 드라이버 예외는 실행기가 처리하므로 최종 상태 쓰기를 막아 중단 당시의 파일을 남긴다.
    const write = store.writeState.bind(store);
    const crash = vi.spyOn(store, "writeState").mockImplementation(async (jobId, state) => {
      if (state.state !== "running") throw new Error("runner stopped");
      await write(jobId, state);
    });
    const runner = runJob(store, id, [driver]);
    try {
      await vi.waitFor(
        async () => {
          expect(await store.readState(id)).toMatchObject({
            state: "running",
            conversationId: "session-1",
          });
        },
        { timeout: 500, interval: 10 },
      );
    } finally {
      release();
      await expect(runner).rejects.toThrow("runner stopped");
      crash.mockRestore();
      vi.useRealTimers();
    }
    expect(await engine.status(id)).toMatchObject({ state: "failed" });
    spawnRunner.mockClear();
    await engine.steer(id, "이어서");
    expect(spawnRunner.mock.calls).toEqual([[id]]);
    await runJob(new JobStore(store.home), id, [driver]);
    expect(vi.mocked(driver.runTurn).mock.calls.map(([turn]) => turn)).toMatchObject([
      { prompt: "첫 지시", conversationId: null },
      { prompt: "이어서", conversationId: "session-1" },
    ]);
  });

  it("retries three times, hides the old answer and runs the pending steer once after a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const id = await finished();
    expect(await engine.result(id)).toMatchObject({ state: "done", text: success.text });
    spawnRunner.mockClear();
    const turns = vi.mocked(driver.runTurn).mockClear();
    await engine.steer(id, "남은 지시");
    const pending = await store.inbox(id);
    expect(pending).toMatchObject([{ kind: "prompt" }]);
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(await engine.status(id)).toMatchObject({ state: "running" });
      expect(spawnRunner).toHaveBeenCalledTimes(attempt);
      vi.advanceTimersByTime(4999);
      expect(await engine.status(id)).toMatchObject({ state: "running" });
      expect(spawnRunner).toHaveBeenCalledTimes(attempt);
      vi.advanceTimersByTime(1);
    }
    expect(await engine.result(id)).toMatchObject({ state: "failed", text: null });
    expect(await store.inbox(id)).toEqual(pending);
    expect(spawnRunner).toHaveBeenCalledTimes(3);
    // 세 번째 실행 시도 뒤 이미 5초가 지났다.
    vi.advanceTimersByTime(54_999);
    expect(await engine.status(id)).toMatchObject({ state: "failed" });
    expect(spawnRunner).toHaveBeenCalledTimes(3);
    expect(turns).not.toHaveBeenCalled();
    turns.mockResolvedValueOnce({ ...success, text: "새 답변" });
    vi.advanceTimersByTime(1);
    expect(await engine.status(id)).toMatchObject({ state: "running" });
    expect(spawnRunner.mock.calls).toEqual([[id], [id], [id], [id]]);
    await runJob(store, id, [driver]);
    expect(await engine.result(id)).toMatchObject({ state: "done", text: "새 답변" });
    expect(await store.inbox(id)).toEqual([]);
    expect(turns.mock.calls.map(([turn]) => turn.prompt)).toEqual(["남은 지시"]);
  });
});

describe("local job responses", () => {
  it("isolates an unreadable state in wait and gather and returns the other result", async () => {
    const good = await finished();
    const bad = await start();
    await mkdir(join(store.dir(bad), "state.json"));
    await expect(engine.status(bad)).rejects.toBeInstanceOf(EngineError);
    await expect(engine.result(bad)).rejects.toMatchObject({ code: "engine_unavailable" });
    const call = await connectTools(engine, { rolesDir: store.home, waitMaxSeconds: 1 });
    const args = { job_ids: [bad, good] };
    const unavailable = [{ job_id: bad, error: "engine_unavailable" }];
    expect(await call("wait", args)).toMatchObject({
      isError: false,
      data: {
        unavailable,
        unknown: [],
        finished: [{ job_id: good, state: "done", text: success.text }],
      },
    });
    expect(await call("gather", args)).toMatchObject({
      isError: false,
      data: {
        unavailable,
        unknown: [],
        workers: [{ job_id: good, state: "done", findings: 0 }],
      },
    });
  });

  it("keeps cancelled refusals in wait and includes zero dropped instructions in cancel", async () => {
    const refusals: TurnOutcome["refusals"] = [{ kind: "write", target: "outside.txt" }];
    vi.mocked(driver.runTurn).mockResolvedValueOnce({
      ...success,
      outcome: "cancelled",
      text: null,
      refusals,
    });
    const id = await finished();
    const call = await connectTools(engine, { rolesDir: store.home, waitMaxSeconds: 1 });
    expect(await call("wait", { job_ids: [id] })).toMatchObject({
      isError: false,
      data: { finished: [{ job_id: id, state: "cancelled", refusals }] },
    });
    expect(await call("cancel", { job_id: id })).toMatchObject({
      isError: false,
      data: { job_id: id, state: "cancelled", dropped_instructions: 0 },
    });
  });
});

describe("company home and workspace", () => {
  it("resolves a relative company home against the current directory", () => {
    const relative = join("local", "company");
    expect(resolveCompanyHome({ VOCALOID_HOME: relative })).toBe(resolve(relative));
  });

  it("fails to hold config directories without recreating a missing workspace", async () => {
    await rmdir(cwd);
    await expect(holdConfigDirs(cwd)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps newly created empty config directories while another worker uses them", async () => {
    const release = await holdConfigDirs(cwd, async () => true);
    await release();
    expect((await readdir(cwd)).sort()).toEqual([".agent", ".agents", "_agent", "_agents"]);
  });

  it("fails the agy turn for a vanished workspace without recreating it", async () => {
    const job = await store.readJob(await start());
    assert.isNotNull(job);
    await rmdir(job.cwd);
    const agy = new AgyDriver(store.home);
    const result = await agy.runTurn({
      job,
      prompt: "첫 지시",
      conversationId: null,
      grants: job.grants,
      signal: new AbortController().signal,
      onProgress: vi.fn(),
      onConversation: vi.fn(),
      onRaw: vi.fn(),
      requestApproval: vi.fn(),
      onSteerable: vi.fn(),
    });
    expect(result.outcome).toBe("failed");
    expect(result.error).toContain(job.cwd);
    await expect(stat(job.cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
