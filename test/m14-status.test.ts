// M14 명세(docs/m14-spec.md) 기반 테스트: 건강 판정, 보통 걸리는 시간, updates, status와 wait의 새 칸.
// 명세를 보고 썼다. 시각은 모두 고정값을 넣는다.
import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { durationsPath, recordDuration, typicalMs } from "../src/engine/local/durations.js";
import {
  DEFAULT_STALL_AFTER_MS,
  elapsedMs,
  HEARTBEAT_MS,
  judgeHealth,
  QUIET_AFTER_MS,
  RUNNER_LOST_AFTER_MS,
} from "../src/engine/local/health.js";
import type { JobStateFile } from "../src/engine/local/job-store.js";
import type { Health, PendingApproval } from "../src/engine/types.js";
import { collectUpdates } from "../src/mcp/updates.js";
import { FakeClock, FakeEngine } from "./fake-engine.js";
import { connectTools, temporaryDir } from "./m2-fixtures.js";
import { pendingApproval } from "./m9-fixtures.js";

const NOW = Date.parse("2026-12-17T13:30:00.000Z");
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

type HealthState = Parameters<typeof judgeHealth>[0];

/** 칸을 undefined로 주면 그 칸이 없는 M14 이전 상태로 본다. */
function running(
  patch: { [K in keyof JobStateFile]?: JobStateFile[K] | undefined } = {},
): HealthState {
  return {
    state: "running",
    approvals: [],
    progress: { lastTool: null, toolCalls: 0, lastActivityAt: null },
    turnStartedAt: ago(30 * MIN),
    heartbeatAt: ago(10 * SEC),
    ...patch,
  } as HealthState;
}

function activity(at: string | null, phase?: "queued" | "running" | "waiting_api" | "retrying") {
  return { lastTool: null, toolCalls: 1, lastActivityAt: at, ...(phase ? { phase } : {}) };
}

describe("health constants", () => {
  it("match the spec", () => {
    expect(HEARTBEAT_MS).toBe(30 * SEC);
    expect(RUNNER_LOST_AFTER_MS).toBe(3 * MIN);
    expect(QUIET_AFTER_MS).toBe(2 * MIN);
    expect(DEFAULT_STALL_AFTER_MS).toBe(10 * MIN);
  });
});

describe("judgeHealth", () => {
  const stall = 10 * MIN;
  const approval = [pendingApproval()];

  const rows: [string, HealthState, number | undefined, Health][] = [
    [
      "1 runner_lost beats a pending approval",
      running({ heartbeatAt: ago(4 * MIN), approvals: approval }),
      stall,
      "runner_lost",
    ],
    [
      "1 runner_lost beats recent activity",
      running({ heartbeatAt: ago(3 * MIN + SEC), progress: activity(ago(5 * SEC)) }),
      stall,
      "runner_lost",
    ],
    [
      "2 waiting_approval beats a queued phase and old activity",
      running({ approvals: approval, progress: activity(ago(HOUR), "queued") }),
      stall,
      "waiting_approval",
    ],
    [
      "3 queued is waiting even after a long quiet time",
      running({ progress: activity(ago(HOUR), "queued") }),
      stall,
      "waiting",
    ],
    [
      "3 retrying is waiting",
      running({ progress: activity(ago(HOUR), "retrying") }),
      stall,
      "waiting",
    ],
    [
      "4 stalled after stallAfterMs since last activity",
      running({ progress: activity(ago(11 * MIN), "running") }),
      stall,
      "stalled",
    ],
    [
      "4 a 20 minute threshold keeps 11 minutes quiet",
      running({ progress: activity(ago(11 * MIN), "waiting_api") }),
      20 * MIN,
      "quiet",
    ],
    [
      "4 undefined stallAfterMs uses 10 minutes",
      running({ progress: activity(ago(11 * MIN)) }),
      undefined,
      "stalled",
    ],
    ["5 quiet after 2 minutes", running({ progress: activity(ago(3 * MIN)) }), stall, "quiet"],
    ["6 active within 2 minutes", running({ progress: activity(ago(90 * SEC)) }), stall, "active"],
    [
      "falls back to turnStartedAt without lastActivityAt",
      running({ turnStartedAt: ago(11 * MIN) }),
      stall,
      "stalled",
    ],
    [
      "turnStartedAt fallback can be quiet",
      running({ turnStartedAt: ago(3 * MIN) }),
      stall,
      "quiet",
    ],
    [
      "lastActivityAt wins over an old turnStartedAt",
      running({ turnStartedAt: ago(HOUR), progress: activity(ago(30 * SEC)) }),
      stall,
      "active",
    ],
    [
      "no timestamps at all is active",
      running({ turnStartedAt: undefined, heartbeatAt: undefined }),
      stall,
      "active",
    ],
    [
      "an old pre-M14 job without heartbeat is not runner_lost",
      running({ turnStartedAt: undefined, heartbeatAt: undefined, progress: activity(null) }),
      stall,
      "active",
    ],
  ];

  it.each(rows)("%s", (_name, state, stallAfterMs, expected) => {
    expect(judgeHealth(state, stallAfterMs, NOW)).toBe(expected);
  });

  it.each(["done", "failed", "cancelled"] as const)("returns null for a %s job", (finished) => {
    const state = running({ state: finished, heartbeatAt: ago(HOUR), turnStartedAt: ago(HOUR) });
    expect(judgeHealth(state, stall, NOW)).toBeNull();
  });
});

describe("elapsedMs", () => {
  it("measures a running turn up to now", () => {
    expect(
      elapsedMs({ state: "running", turnStartedAt: ago(90 * SEC), updatedAt: ago(10 * SEC) }, NOW),
    ).toBe(90 * SEC);
  });

  it("measures a finished turn from turnStartedAt to updatedAt", () => {
    expect(
      elapsedMs({ state: "done", turnStartedAt: ago(5 * MIN), updatedAt: ago(2 * MIN) }, NOW),
    ).toBe(3 * MIN);
  });

  it("is null without turnStartedAt", () => {
    expect(elapsedMs({ state: "running", updatedAt: ago(0) }, NOW)).toBeNull();
    expect(elapsedMs({ state: "failed", updatedAt: ago(0) }, NOW)).toBeNull();
  });
});

describe("durations", () => {
  const kind = { provider: "codex", role: "리뷰" };
  const add = (home: string, ms: number, k: { provider: string; role: string | null } = kind) =>
    recordDuration(home, { ...k, ms, at: new Date(NOW).toISOString() });

  it("is null with fewer than 3 records", async () => {
    const home = await temporaryDir();
    expect(await typicalMs(home, kind)).toBeNull();
    await add(home, 1000);
    await add(home, 2000);
    expect(await typicalMs(home, kind)).toBeNull();
  });

  it("takes the median of an odd count", async () => {
    const home = await temporaryDir();
    for (const ms of [90_000, 10_000, 30_000]) await add(home, ms);
    expect(await typicalMs(home, kind)).toBe(30_000);
  });

  it("takes the median of an even count", async () => {
    const home = await temporaryDir();
    for (const ms of [40_000, 10_000, 30_000, 20_000]) await add(home, ms);
    expect(await typicalMs(home, kind)).toBe(25_000);
  });

  it("keeps only the last 20 per provider and role", async () => {
    const home = await temporaryDir();
    await add(home, 5, { provider: "claude", role: null });
    // 처음 5개는 아주 길고 나중 20개는 짧다. 앞의 것이 남으면 중앙값이 바뀐다.
    for (let i = 0; i < 5; i++) await add(home, 10 * HOUR);
    for (let i = 1; i <= 20; i++) await add(home, i * SEC);
    const raw = JSON.parse(await readFile(durationsPath(home), "utf8")) as {
      provider: string;
      role: string | null;
      ms: number;
    }[];
    const mine = raw.filter((e) => e.provider === "codex" && e.role === "리뷰");
    expect(mine).toHaveLength(20);
    expect(mine.every((e) => e.ms <= 20 * SEC)).toBe(true);
    expect(raw.filter((e) => e.provider === "claude")).toHaveLength(1);
    expect(await typicalMs(home, kind)).toBe(10.5 * SEC);
  });

  it("keeps roles and providers apart", async () => {
    const home = await temporaryDir();
    for (const ms of [1000, 2000, 3000]) await add(home, ms, { provider: "codex", role: "리뷰" });
    for (const ms of [7000, 8000, 9000]) await add(home, ms, { provider: "codex", role: null });
    for (const ms of [4000, 5000]) await add(home, ms, { provider: "claude", role: "리뷰" });
    expect(await typicalMs(home, { provider: "codex", role: "리뷰" })).toBe(2000);
    expect(await typicalMs(home, { provider: "codex", role: null })).toBe(8000);
    expect(await typicalMs(home, { provider: "claude", role: "리뷰" })).toBeNull();
  });
});

describe("collectUpdates", () => {
  const network = { domains: [] };
  async function job(engine: FakeEngine, title: string, role?: string) {
    const { jobId } = await engine.start({
      provider: "codex",
      prompt: "비밀 프롬프트",
      cwd: process.cwd(),
      title,
      ...(role ? { role } : {}),
      network,
    });
    return jobId;
  }
  function finish(engine: FakeEngine, id: string, agoMs: number, text = "결과 본문") {
    engine.finish(id, text);
    engine.setStatus(id, { updatedAt: ago(agoMs), elapsedMs: 65_400 }, NOW - agoMs);
  }

  it("splits jobs into needs_attention, stalled, finished and running_count", async () => {
    const engine = new FakeEngine();
    const asking = await job(engine, "승인", "구현");
    engine.ask(asking, [pendingApproval()] as PendingApproval[]);
    engine.setStatus(asking, {}, NOW - 3 * 24 * HOUR);
    const stalled = await job(engine, "멈춤");
    engine.setStatus(
      stalled,
      { health: "stalled", elapsedMs: 15 * MIN, progress: activity(ago(12 * MIN)) },
      NOW - 3 * 24 * HOUR,
    );
    const lost = await job(engine, "실행기 잃음");
    engine.setStatus(lost, { health: "runner_lost" }, NOW - 3 * 24 * HOUR);
    const quiet = await job(engine, "조용");
    engine.setStatus(quiet, { health: "quiet" }, NOW - 3 * 24 * HOUR);
    const active = await job(engine, "활동");
    engine.setStatus(active, { health: "active" });
    const doneJob = await job(engine, "끝", "리뷰");
    finish(engine, doneJob, HOUR);
    const failed = await job(engine, "실패");
    engine.fail(failed, "오류입니다.");
    engine.setStatus(failed, { updatedAt: ago(2 * HOUR) }, NOW - 2 * HOUR);
    const cancelled = await job(engine, "중단");
    engine.setState(cancelled, "cancelled");
    engine.setStatus(cancelled, { updatedAt: ago(3 * HOUR) }, NOW - 3 * HOUR);

    const out = await collectUpdates(engine, undefined, new Date(NOW));
    expect(out.checked_at).toBe(new Date(NOW).toISOString());
    expect(out.needs_attention).toHaveLength(1);
    expect(out.needs_attention[0]).toMatchObject({
      job_id: asking,
      title: "승인",
      role: "구현",
      provider: "codex",
    });
    expect(out.needs_attention[0]?.approvals).toHaveLength(1);
    expect(out.stalled.map((s) => s.job_id).sort()).toEqual([stalled, lost].sort());
    expect(out.stalled.find((s) => s.job_id === stalled)).toEqual({
      job_id: stalled,
      title: "멈춤",
      role: null,
      provider: "codex",
      elapsed_s: 900,
      health: "stalled",
      last_activity_at: ago(12 * MIN),
    });
    expect(out.finished.map((f) => f.job_id)).toEqual([doneJob, failed, cancelled]);
    expect(out.finished[0]).toEqual({
      job_id: doneJob,
      title: "끝",
      role: "리뷰",
      provider: "codex",
      state: "done",
      finished_at: ago(HOUR),
      elapsed_s: 65,
      error: null,
    });
    expect(out.finished[1]).toMatchObject({ state: "failed", error: "오류입니다." });
    expect(out.finished[2]).toMatchObject({ state: "cancelled" });
    expect(JSON.stringify(out)).not.toContain("결과 본문");
    expect(JSON.stringify(out)).not.toContain("비밀 프롬프트");
    expect(out.running_count).toBe(2);
  });

  it("looks back 24 hours by default", async () => {
    const engine = new FakeEngine();
    const recent = vi.spyOn(engine, "recent");
    const inside = await job(engine, "23시간 전");
    finish(engine, inside, 23 * HOUR);
    const outside = await job(engine, "25시간 전");
    finish(engine, outside, 25 * HOUR);
    const out = await collectUpdates(engine, undefined, new Date(NOW));
    expect(recent).toHaveBeenCalledWith(new Date(NOW - 24 * HOUR));
    expect(out.finished.map((f) => f.job_id)).toEqual([inside]);
  });

  it("uses since for finished jobs only", async () => {
    const engine = new FakeEngine();
    const old = await job(engine, "옛날");
    finish(engine, old, 2 * HOUR);
    const fresh = await job(engine, "방금");
    finish(engine, fresh, 10 * MIN);
    const asking = await job(engine, "승인");
    engine.ask(asking, [pendingApproval()]);
    engine.setStatus(asking, {}, NOW - 5 * HOUR);
    const out = await collectUpdates(engine, new Date(NOW - HOUR), new Date(NOW));
    expect(out.finished.map((f) => f.job_id)).toEqual([fresh]);
    expect(out.needs_attention.map((a) => a.job_id)).toEqual([asking]);
  });

  it("returns the newest 20 finished jobs first", async () => {
    const engine = new FakeEngine();
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) {
      const id = await job(engine, `일 ${i}`);
      // i가 클수록 최근
      finish(engine, id, (25 - i) * MIN);
      ids.push(id);
    }
    const out = await collectUpdates(engine, undefined, new Date(NOW));
    expect(out.finished).toHaveLength(20);
    expect(out.finished.map((f) => f.job_id)).toEqual(ids.slice(5).reverse());
  });
});

describe("tools", () => {
  async function tools(engine: FakeEngine) {
    return connectTools(engine, {
      clock: new FakeClock(),
      waitPollMs: 250,
      companyHome: await temporaryDir(),
      rolesDir: await temporaryDir(),
    });
  }

  it("updates accepts no input and returns checked_at", async () => {
    const engine = new FakeEngine();
    const call = await tools(engine);
    const before = Date.now();
    const { isError, data } = await call("updates", {});
    expect(isError).toBe(false);
    const checked = Date.parse(String(data?.checked_at));
    expect(checked).toBeGreaterThanOrEqual(before - 1000);
    expect(data).toMatchObject({
      needs_attention: [],
      stalled: [],
      finished: [],
      running_count: 0,
    });
  });

  it("updates rejects an unparsable since", async () => {
    const call = await tools(new FakeEngine());
    expect((await call("updates", { since: "어제쯤" })).isError).toBe(true);
  });

  it("updates accepts a previous checked_at as since", async () => {
    const engine = new FakeEngine();
    const call = await tools(engine);
    const first = await call("updates", {});
    const second = await call("updates", { since: first.data?.checked_at });
    expect(second.isError).toBe(false);
  });

  it("status shows the M14 fields", async () => {
    const engine = new FakeEngine();
    const call = await tools(engine);
    const { jobId } = await engine.start({
      provider: "codex",
      prompt: "x",
      cwd: process.cwd(),
      title: "로그인",
      role: "리뷰",
      network: { domains: [] },
    });
    engine.setStatus(jobId, {
      elapsedMs: 65_400,
      typicalMs: 120_600,
      health: "quiet",
      stalledAt: null,
      heartbeatAt: ago(10 * SEC),
    });
    const { isError, data } = await call("status", { job_id: jobId });
    expect(isError).toBe(false);
    expect(data).toMatchObject({
      role: "리뷰",
      title: "로그인",
      elapsed_s: 65,
      health: "quiet",
      typical_s: 121,
      stalled_at: null,
      heartbeat_at: ago(10 * SEC),
    });
  });

  it("status shows null elapsed and typical time when unknown", async () => {
    const engine = new FakeEngine();
    const call = await tools(engine);
    const { jobId } = await engine.start({
      provider: "codex",
      prompt: "x",
      cwd: process.cwd(),
      network: { domains: [] },
    });
    engine.finish(jobId, "끝");
    engine.setStatus(jobId, { health: null, elapsedMs: null, typicalMs: null });
    const { data } = await call("status", { job_id: jobId });
    expect(data).toMatchObject({
      role: null,
      title: null,
      elapsed_s: null,
      health: null,
      typical_s: null,
    });
  });

  it("wait adds running entries for still_running jobs", async () => {
    const engine = new FakeEngine();
    const call = await tools(engine);
    const { jobId } = await engine.start({
      provider: "codex",
      prompt: "x",
      cwd: process.cwd(),
      network: { domains: [] },
    });
    engine.setStatus(jobId, { elapsedMs: 30_400, health: "active", typicalMs: null });
    const { isError, data } = await call("wait", { job_ids: [jobId], timeout_seconds: 1 });
    expect(isError).toBe(false);
    expect(data?.still_running).toEqual([jobId]);
    expect(data?.running).toEqual([
      { job_id: jobId, elapsed_s: 30, health: "active", typical_s: null },
    ]);
  });
});
