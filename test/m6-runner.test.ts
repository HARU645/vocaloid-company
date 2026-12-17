import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnOutcome, WorkerDriver } from "../src/engine/local/driver.js";
import { type JobRecord, JobStore } from "../src/engine/local/job-store.js";
import { LocalEngine } from "../src/engine/local/local-engine.js";
import { acquireLock, isLocked } from "../src/engine/local/lock.js";
import { initialState, runJob } from "../src/engine/local/runner.js";
import { temporaryDir } from "./m2-fixtures.js";

const network = { domains: ["example.org"] };
const grants = { ...network, folders: [] };
const progress = { lastTool: "list_dir", toolCalls: 2, lastActivityAt: "2026-12-16T05:00:00Z" };
const success: TurnOutcome = {
  outcome: "done",
  conversationId: "conversation-1",
  text: "작업 완료",
  error: null,
  refusals: [{ kind: "read", target: "private.txt" }],
};

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, ready };
}

let store: JobStore;
let engine: LocalEngine;
let driver: WorkerDriver;
let runners: Promise<void>[];
let release: ReturnType<typeof gate>;

function run(id: string) {
  return runJob(store, id, [driver], { pollMs: 10 });
}

function server(spawnRunner: (id: string) => void, jobs = store) {
  return new LocalEngine({ store: jobs, drivers: [driver], spawnRunner, cancelTimeoutMs: 1500 });
}

function start(target = engine) {
  return target.start({
    provider: "gemini",
    prompt: "첫 지시",
    systemPrompt: "역할",
    title: "제목",
    cwd: store.home,
    network,
  });
}

beforeEach(async () => {
  store = new JobStore(await temporaryDir());
  runners = [];
  release = gate();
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
  engine = server((id) => runners.push(run(id)));
});

afterEach(async () => {
  release.open();
  vi.useRealTimers();
  await Promise.all(runners);
});

async function pausedTurn() {
  const entered = gate();
  vi.mocked(driver.runTurn).mockImplementationOnce(async (input) => {
    input.onConversation("conversation-1");
    input.onProgress(progress);
    input.onRaw('{"event":"init"}');
    entered.open();
    await release.ready;
    return success;
  });
  const { jobId } = await start();
  await entered.ready;
  return jobId;
}

function turns() {
  return vi.mocked(driver.runTurn).mock.calls.map(([turn]) => turn);
}

async function seed() {
  const job: JobRecord = {
    id: `vc-${randomUUID()}`,
    provider: "gemini",
    cwd: store.home,
    grants,
    model: null,
    thinking: null,
    mode: "sandbox",
    systemPrompt: null,
    title: null,
    cliVersion: "1.5.0",
    createdAt: new Date().toISOString(),
  };
  await store.create(job, "이미 받은 지시");
  const taken = (await store.inbox(job.id)).map(({ name }) => name);
  expect(taken).toHaveLength(1);
  const state = { ...initialState(job), taken, conversationId: "old-session" };
  return { id: job.id, state };
}

describe("LocalEngine and runJob", () => {
  it("rejects an unsafe workspace before starting a runner", async () => {
    driver.checkWorkspace = async () => "hooks.json";
    await expect(start()).rejects.toThrow(/hooks\.json/);
    expect(runners).toHaveLength(0);
    expect(driver.runTurn).not.toHaveBeenCalled();
  });

  it("starts a runner for an unclaimed first prompt found by another server", async () => {
    const { id } = await seed();
    expect(await engine.status(id)).toMatchObject({ state: "running" });
    expect(runners).toHaveLength(1);
    await Promise.all(runners);
    expect(turns()).toMatchObject([{ prompt: "이미 받은 지시", conversationId: null }]);
    expect(await engine.result(id)).toMatchObject({ state: "done", text: success.text });
  });

  it("shares running progress, claims and the final answer across server instances", async () => {
    const id = await pausedTurn();
    expect(id).toMatch(/^vc-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/);
    const spawn = vi.fn();
    const other = server(spawn, new JobStore(store.home));
    expect(await store.readJob(id)).toMatchObject({
      id,
      provider: "gemini",
      systemPrompt: "역할",
      title: "제목",
      cliVersion: "1.5.0",
      grants,
    });
    expect(await isLocked(id)).toBe(true);
    const names = (await store.inbox(id)).map(({ name }) => name);
    expect(names).toHaveLength(1);
    expect(await store.readState(id)).toMatchObject({ state: "running", taken: names });
    // 파일 재시도도 타이머를 쓰므로 시간을 멈추지 않는다. 진행 상황은 1초 안에 쓰인다.
    await vi.waitFor(
      async () => {
        expect(await store.readState(id)).toMatchObject({
          state: "running",
          conversationId: "conversation-1",
          progress,
        });
      },
      { timeout: 4000 },
    );
    expect(await other.status(id)).toMatchObject({
      state: "running",
      progress,
      grants,
      network,
      capabilities: { liveSteer: false, cancel: true },
    });
    expect(await other.result(id)).toMatchObject({ state: "running", text: null });
    release.open();
    await Promise.all(runners);
    expect(await other.result(id)).toMatchObject({
      state: "done",
      text: success.text,
      error: null,
      refusals: success.refusals,
      network,
    });
    expect(await other.status(id)).toMatchObject({ state: "done", refusals: success.refusals });
    expect(spawn).not.toHaveBeenCalled();
    expect(await store.inbox(id)).toEqual([]);
    expect(await readdir(join(store.dir(id), "done"))).toEqual(names);
    expect((await readFile(join(store.dir(id), "events.jsonl"), "utf8")).trim()).toBe(
      '{"event":"init"}',
    );
    expect(await isLocked(id)).toBe(false);
  });

  it("preserves a failed turn's error and refusals", async () => {
    vi.mocked(driver.runTurn).mockResolvedValueOnce({
      ...success,
      outcome: "failed",
      text: null,
      error: "CLI failed",
    });
    const { jobId } = await start();
    await Promise.all(runners);
    expect(await engine.result(jobId)).toMatchObject({
      state: "failed",
      text: null,
      error: "CLI failed",
      refusals: success.refusals,
    });
  });

  it("records driver exceptions as failures and releases the lock", async () => {
    vi.mocked(driver.runTurn).mockRejectedValueOnce(new Error("driver exception"));
    const { jobId } = await start();
    await Promise.all(runners);
    expect(await engine.result(jobId)).toMatchObject({
      state: "failed",
      text: null,
      error: expect.stringContaining("driver exception"),
    });
    expect(await isLocked(jobId)).toBe(false);
    expect(await store.inbox(jobId)).toEqual([]);
  });

  it("queues a steer until the next turn of the same conversation", async () => {
    const id = await pausedTurn();
    expect(await engine.steer(id, "다음 지시")).toEqual({ delivery: "queued" });
    expect(turns()).toHaveLength(1);
    release.open();
    await Promise.all(runners);
    expect(turns()).toMatchObject([
      { prompt: "첫 지시", conversationId: null, grants },
      { prompt: "다음 지시", conversationId: "conversation-1", grants },
    ]);
  });

  it("waits for the active turn to stop and drops only earlier pending instructions", async () => {
    const entered = gate();
    const aborted = gate();
    vi.mocked(driver.runTurn).mockImplementationOnce(async ({ signal }) => {
      signal.addEventListener("abort", aborted.open, { once: true });
      entered.open();
      await release.ready;
      return { ...success, outcome: "cancelled", text: null };
    });
    const { jobId } = await start();
    await entered.ready;
    await engine.steer(jobId, "버림 1");
    await engine.steer(jobId, "버림 2");
    const settled = vi.fn();
    const cancel = engine.cancel(jobId).then((answer) => {
      settled();
      return answer;
    });
    await aborted.ready;
    expect(settled).not.toHaveBeenCalled();
    release.open();
    expect(await cancel).toEqual({ state: "cancelled", error: null, droppedInstructions: 2 });
    await Promise.all(runners);
    expect(await engine.result(jobId)).toMatchObject({ state: "cancelled", text: null });
    await engine.steer(jobId, "중단 후");
    await Promise.all(runners);
    expect(turns().map((turn) => turn.prompt)).toEqual(["첫 지시", "중단 후"]);
    expect(await engine.result(jobId)).toMatchObject({ state: "done", text: success.text });
  });

  it("cancels before the first turn starts", async () => {
    const delayed = server((id) => runners.push(release.ready.then(() => run(id))));
    const { jobId } = await start(delayed);
    const outcome = delayed.cancel(jobId);
    await vi.waitFor(async () => {
      expect((await store.inbox(jobId)).map(({ kind }) => kind)).toEqual(["prompt", "cancel"]);
    });
    release.open();
    expect(await outcome).toEqual({ state: "cancelled", error: null, droppedInstructions: 1 });
    await Promise.all(runners);
    expect(driver.runTurn).not.toHaveBeenCalled();
    expect(await store.inbox(jobId)).toEqual([]);
  });

  it("runs later instructions even if the runner sees prompt, cancel and prompt together", async () => {
    const { id } = await seed();
    await store.addCancel(id);
    await store.addPrompt(id, "중단 뒤 지시");
    await run(id);
    expect(turns().map((turn) => turn.prompt)).toEqual(["중단 뒤 지시"]);
    expect(await engine.result(id)).toMatchObject({ state: "done", text: success.text });
  });

  it("keeps the completed state when a turn finishes before cancellation takes effect", async () => {
    const id = await pausedTurn();
    const queued = gate();
    const enqueue = store.addCancel.bind(store);
    vi.spyOn(store, "addCancel").mockImplementationOnce(async (jobId) => {
      const name = await enqueue(jobId);
      queued.open();
      return name;
    });
    const cancellation = engine.cancel(id);
    await queued.ready;
    release.open();
    await Promise.all(runners);
    expect(await cancellation).toEqual({ state: "done", error: null, droppedInstructions: 0 });
    expect(await engine.result(id)).toMatchObject({ state: "done", text: success.text });
  });

  it("reports a dead runner without replaying its work, then resumes with steer", async () => {
    const { id, state } = await seed();
    await store.writeState(id, { ...state, state: "running" });
    expect(await engine.status(id)).toMatchObject({
      state: "failed",
      error: expect.stringMatching(/steer/),
    });
    expect(await engine.result(id)).toMatchObject({ state: "failed", text: null });
    expect(runners).toHaveLength(0);
    await engine.steer(id, "변경 확인");
    await Promise.all(runners);
    expect(turns()).toMatchObject([{ prompt: "변경 확인", conversationId: "old-session" }]);
    expect(await engine.result(id)).toMatchObject({ state: "done", text: success.text });
    expect(await store.inbox(id)).toEqual([]);
    expect(await readdir(join(store.dir(id), "done"))).toEqual(expect.arrayContaining(state.taken));
  });

  it.each(["running", "done"] as const)(
    "archives a %s turn left in inbox without replaying it",
    async (previous) => {
      const { id, state } = await seed();
      await store.writeState(id, {
        ...state,
        state: previous,
        text: previous === "done" ? "기존 답변" : null,
      });
      await run(id);
      expect(driver.runTurn).not.toHaveBeenCalled();
      expect(await store.inbox(id)).toEqual([]);
      expect(await readdir(join(store.dir(id), "done"))).toEqual(state.taken);
      expect(await store.readState(id)).toMatchObject(
        previous === "done"
          ? { state: "done", text: "기존 답변" }
          : { state: "failed", error: expect.stringMatching(/steer/) },
      );
    },
  );

  it("allows only one of two simultaneous runners to enter the driver", async () => {
    const { id } = await seed();
    vi.mocked(driver.runTurn).mockImplementation(async () => {
      await release.ready;
      return success;
    });
    runners.push(run(id), run(id));
    const exited = vi.fn();
    void Promise.race(runners).then(exited);
    await vi.waitFor(() => {
      expect(exited).toHaveBeenCalledOnce();
      expect(driver.runTurn).toHaveBeenCalledTimes(1);
    });
    expect(await isLocked(id)).toBe(true);
    release.open();
    await Promise.all(runners);
    expect(driver.runTurn).toHaveBeenCalledTimes(1);
  });

  it("gives up after three failed launches spaced five seconds apart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const spawn = vi.fn();
    const stalled = server(spawn);
    const { jobId } = await start(stalled);
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect((await stalled.status(jobId)).state).toBe("running");
      vi.advanceTimersByTime(4999);
      expect((await stalled.status(jobId)).state).toBe("running");
      expect(spawn).toHaveBeenCalledTimes(attempt);
      vi.advanceTimersByTime(1);
    }
    expect(await stalled.status(jobId)).toMatchObject({
      state: "failed",
      error: expect.stringMatching(/빌드|build/),
    });
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it("cleans up jobs by completion age at the next start and keeps active jobs", async () => {
    const day = 86_400_000;
    const expired = await seed();
    const recent = await seed();
    const active = await seed();
    for (const job of [expired, recent, active]) {
      await store.archive(job.id, job.state.taken);
      const updatedAt = new Date(Date.now() - (job === recent ? 29 : 31) * day).toISOString();
      await store.writeState(job.id, {
        ...job.state,
        updatedAt,
        state: job === active ? "running" : "done",
      });
    }
    const lock = await acquireLock(active.id);
    expect(lock).not.toBeNull();
    try {
      const { jobId } = await start();
      await Promise.all(runners);
      await vi.waitFor(async () => {
        expect((await store.listJobIds()).sort()).toEqual([recent.id, active.id, jobId].sort());
      });
    } finally {
      await lock?.release();
    }
  });

  it.each(["vc-../x", "vc-..\\x", "vc-not-a-uuid", "vc-", "../outside"])(
    "rejects malformed ID %s on every job operation",
    async (id) => {
      for (const operation of [
        () => engine.status(id),
        () => engine.result(id),
        () => engine.steer(id, "추가"),
        () => engine.cancel(id),
      ]) {
        await expect(operation()).rejects.toMatchObject({ code: "job_not_found" });
      }
      expect(runners).toHaveLength(0);
    },
  );
});

describe("runner lock", () => {
  it("excludes the second owner, then allows reacquisition", async () => {
    const id = `vc-${randomUUID()}`;
    const first = await acquireLock(id);
    expect(first).not.toBeNull();
    try {
      expect(await acquireLock(id)).toBeNull();
    } finally {
      await first?.release();
    }
    const next = await acquireLock(id);
    expect(next).not.toBeNull();
    await next?.release();
  });

  it("observes the lock without taking or releasing it", async () => {
    const id = `vc-${randomUUID()}`;
    expect(await isLocked(id)).toBe(false);
    const lock = await acquireLock(id);
    expect(lock).not.toBeNull();
    try {
      expect(await isLocked(id)).toBe(true);
      expect(await isLocked(id)).toBe(true);
      expect(await acquireLock(id)).toBeNull();
    } finally {
      await lock?.release();
    }
    expect(await isLocked(id)).toBe(false);
  });
});
