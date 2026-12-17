import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeClock, FakeEngine } from "./fake-engine.js";
import { connectTools } from "./m2-fixtures.js";

let engine: FakeEngine;
let clock: FakeClock;
let call: Awaited<ReturnType<typeof connectTools>>;
const task = { provider: "codex", prompt: "Review", cwd: process.cwd() };

async function start() {
  return (await engine.start({ ...task, network: { domains: [] } })).jobId;
}

beforeEach(async () => {
  vi.stubEnv("VOCALOID_WAIT_MAX_SECONDS", undefined);
  engine = new FakeEngine();
  clock = new FakeClock();
  call = await connectTools(engine, { clock, waitPollMs: 250 });
});
afterEach(() => vi.unstubAllEnvs());

describe("wait", () => {
  it.each([0, 21])("rejects %i IDs before querying the engine", async (count) => {
    const ids = Array.from({ length: count }, (_, i) => `job-${i}`);
    expect((await call("wait", { job_ids: ids })).isError).toBe(true);
    expect(engine.statusCalls).toBe(0);
  });

  it("accepts 20 IDs and returns all already finished jobs without sleeping", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const id = await start();
      engine.finish(id, `answer ${i}`);
      ids.push(id);
    }
    const { isError, data } = await call("wait", { job_ids: ids });
    expect(isError).toBe(false);
    expect(data).toMatchObject({
      needs_attention: [],
      still_running: [],
      unknown: [],
      unavailable: [],
      timed_out: false,
      timeout_seconds: 45,
    });
    expect(data?.finished).toHaveLength(20);
    for (const [i, job_id] of ids.entries()) {
      expect(data?.finished).toContainEqual({
        job_id,
        state: "done",
        text: `answer ${i}`,
        error: null,
        network: { domains: [] },
        refusals: [],
      });
    }
    expect(clock.now()).toBe(0);
  });

  it.each(["done", "failed", "cancelled"] as const)(
    "returns on the first %s job and deduplicates IDs",
    async (state) => {
      const running = await start();
      const first = await start();
      const text = state === "done" ? "first result" : null;
      const error = state === "failed" ? "worker failed" : null;
      clock.at(500, () => {
        if (state === "done") engine.finish(first, "first result");
        else if (state === "failed") engine.fail(first, "worker failed");
        else engine.setState(first, "cancelled");
      });
      clock.at(1000, () => engine.finish(running, "later result"));
      expect(
        await call("wait", { job_ids: [running, first, running, first], timeout_seconds: 4 }),
      ).toEqual({
        isError: false,
        data: {
          finished: [{ job_id: first, state, text, error, network: { domains: [] }, refusals: [] }],
          needs_attention: [],
          still_running: [running],
          running: [{ job_id: running, elapsed_s: null, health: "active", typical_s: null }],
          unknown: [],
          unavailable: [],
          timed_out: false,
          timeout_seconds: 4,
        },
      });
      expect(clock.now()).toBe(500);
    },
  );

  it("returns permission requests immediately while another job is running", async () => {
    const pending = await start();
    const active = await start();
    engine.setState(pending, "needs_permission");
    expect(await call("wait", { job_ids: [active, pending] })).toMatchObject({
      isError: false,
      data: {
        finished: [],
        needs_attention: [{ job_id: pending, state: "needs_permission" }],
        still_running: [active],
        unknown: [],
        unavailable: [],
        timed_out: false,
      },
    });
    expect(clock.now()).toBe(0);
  });

  it.each([{}, { timeout_seconds: 120 }])(
    "times out at the default 45-second cap for %j",
    async (request) => {
      const id = await start();
      expect(await call("wait", { job_ids: [id], ...request })).toEqual({
        isError: false,
        data: {
          finished: [],
          needs_attention: [],
          still_running: [id],
          running: [{ job_id: id, elapsed_s: null, health: "active", typical_s: null }],
          unknown: [],
          unavailable: [],
          timed_out: true,
          timeout_seconds: 45,
        },
      });
      expect(clock.now()).toBe(45000);
    },
  );

  it.each([
    [1, 1],
    [7, 2],
  ])("uses the requested %i seconds up to the configured cap", async (requested, used) => {
    const invoke = await connectTools(engine, { clock, waitPollMs: 250, waitMaxSeconds: 2 });
    const id = await start();
    expect(await invoke("wait", { job_ids: [id], timeout_seconds: requested })).toMatchObject({
      isError: false,
      data: { timed_out: true, timeout_seconds: used, still_running: [id] },
    });
    expect(clock.now()).toBe(used * 1000);
  });

  it("keeps waiting for known jobs when an ID is unknown", async () => {
    const known = await start();
    clock.at(250, () => engine.finish(known, "answer"));
    expect(await call("wait", { job_ids: ["missing", known, "missing"] })).toMatchObject({
      isError: false,
      data: {
        unknown: [
          { job_id: "missing", error: "job_not_found", message: expect.stringMatching(/\S/) },
        ],
        finished: [{ job_id: known, state: "done", text: "answer", error: null }],
        needs_attention: [],
        still_running: [],
        timed_out: false,
      },
    });
  });

  it("keeps other finished results when a job vanishes between status and result", async () => {
    const kept = await start();
    const vanished = await start();
    engine.finish(kept, "kept answer");
    engine.finish(vanished, "lost answer");
    const original = engine.result.bind(engine);
    vi.spyOn(engine, "result").mockImplementation(async (jobId) => {
      if (jobId === vanished) {
        const { EngineError } = await import("../src/engine/types.js");
        throw new EngineError("job_not_found", "사라진 작업입니다. 다시 확인하세요.");
      }
      return original(jobId);
    });
    expect(await call("wait", { job_ids: [kept, vanished] })).toMatchObject({
      isError: false,
      data: {
        finished: [{ job_id: kept, state: "done", text: "kept answer" }],
        unknown: [{ job_id: vanished, error: "job_not_found" }],
      },
    });
  });

  it("returns job_not_found when every ID is unknown", async () => {
    expect(await call("wait", { job_ids: ["missing", "absent"] })).toMatchObject({
      isError: true,
      data: { error: "job_not_found" },
    });
  });

  it("fails the whole call if the engine disconnects while polling", async () => {
    const active = await start();
    clock.at(250, () => {
      engine.available = false;
    });
    expect(await call("wait", { job_ids: ["missing", active] })).toMatchObject({
      isError: true,
      data: { error: "engine_unavailable" },
    });
  });
});
