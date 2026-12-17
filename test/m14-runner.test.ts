// M14 명세(docs/m14-spec.md) 기반 테스트: 실행기의 알림, 생존 신호, 멈춤 판정, 걸린 시간 기록.
// 명세를 보고 썼다. 가짜 드라이버와 임시 VOCALOID_HOME을 쓰고 알림은 가짜 notify로 받는다.
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalDecision } from "../src/engine/local/driver.js";
import { durationsPath } from "../src/engine/local/durations.js";
import type { JobRecord, JobStateFile } from "../src/engine/local/job-store.js";
import { INTERRUPTED_MESSAGE, initialState } from "../src/engine/local/runner.js";
import type { JobNotice } from "../src/engine/types.js";
import { notifyConfigPath } from "../src/notify/config.js";
import { createNotifier } from "../src/notify/notifier.js";
import {
  closeWorlds,
  commandRequest,
  done,
  gate,
  pending,
  severalPolls,
  sleep,
  type World,
  world,
} from "./m9-fixtures.js";

const PROMPT = "비밀 프롬프트: src/secret.ts를 고쳐라";

afterEach(closeWorlds);

type Failures = { channel: string; detail: string }[];

function notifySpy(result: Failures = []) {
  return vi.fn(async (_notice: JobNotice): Promise<Failures> => result);
}

function events(spy: ReturnType<typeof notifySpy>): JobNotice["event"][] {
  return spy.mock.calls.map(([n]) => n.event);
}

async function state(w: World, id: string): Promise<JobStateFile> {
  const s = await w.store.readState(id);
  if (!s) throw new Error("state.json이 없습니다");
  return s;
}

async function eventLines(w: World, id: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(join(w.store.dir(id), "events.jsonl"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** 역할과 제목이 있는 작업을 실행기 없이 만든다. */
async function seedRole(w: World, role: string | null, title: string | null) {
  const job: JobRecord = {
    id: `vc-${randomUUID()}`,
    provider: "gemini",
    cwd: w.cwd,
    grants: { folders: [], domains: [] },
    model: null,
    thinking: null,
    mode: "sandbox",
    systemPrompt: null,
    title,
    role,
    cliVersion: "1.5.0",
    createdAt: new Date().toISOString(),
  };
  await w.store.create(job, PROMPT);
  return job.id;
}

describe("runner notices at the end of a turn", () => {
  it("sends done after the final state is written and records notified", async () => {
    const seen: { state: string | undefined; notified: string[] | undefined }[] = [];
    let w!: World;
    const notify = vi.fn(async (n: JobNotice): Promise<Failures> => {
      const s = await w.store.readState(n.jobId);
      seen.push({ state: s?.state, notified: s?.notified });
      return [];
    });
    w = await world({ runner: { notify } });
    const id = await seedRole(w, "리뷰", "로그인 리뷰");
    await w.run(id);

    expect(events(notify)).toEqual(["done"]);
    const n = notify.mock.calls[0]?.[0];
    expect(n).toMatchObject({
      event: "done",
      jobId: id,
      provider: "gemini",
      role: "리뷰",
      title: "로그인 리뷰",
      error: null,
    });
    expect(n?.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(n?.at ?? ""))).toBe(false);
    expect(seen).toEqual([{ state: "done", notified: ["done"] }]);
    const s = await state(w, id);
    expect(s.notified).toEqual(["done"]);
    expect(Number.isNaN(Date.parse(s.turnStartedAt ?? ""))).toBe(false);
  });

  it("never passes the prompt or working folder to notify", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify } });
    const id = await seedRole(w, null, null);
    await w.run(id);
    const sent = JSON.stringify(notify.mock.calls);
    expect(sent).not.toContain("비밀 프롬프트");
    expect(sent).not.toContain(w.cwd);
    expect(sent).not.toContain(JSON.stringify(w.cwd).slice(1, -1));
  });

  it("sends failed with the error", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify } });
    w.driver.runTurn.mockResolvedValueOnce({
      ...done,
      outcome: "failed",
      text: null,
      error: "빌드가 깨졌습니다. 로그를 보세요.",
    });
    const id = await seedRole(w, null, null);
    await w.run(id);
    expect(events(notify)).toEqual(["failed"]);
    expect(notify.mock.calls[0]?.[0].error).toBe("빌드가 깨졌습니다. 로그를 보세요.");
    expect((await state(w, id)).notified).toEqual(["failed"]);
  });

  it("sends nothing for a cancelled turn", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify } });
    const entered = gate();
    w.driver.runTurn.mockImplementationOnce(async ({ signal }) => {
      entered.open();
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
      return { ...done, outcome: "cancelled", text: null };
    });
    const id = await w.start();
    await entered.ready;
    expect((await w.engine.cancel(id)).state).toBe("cancelled");
    await w.finished();
    expect(notify).not.toHaveBeenCalled();
    expect((await state(w, id)).notified ?? []).toEqual([]);
  });

  it("does not notify a turn closed as interrupted by the next runner", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify } });
    const { id, job } = await w.seed();
    const taken = (await w.store.inbox(id)).map(({ name }) => name);
    await w.store.writeState(id, { ...initialState(job), taken });
    await w.run(id);
    const s = await state(w, id);
    expect(s.state).toBe("failed");
    expect(s.error).toBe(INTERRUPTED_MESSAGE);
    expect(notify).not.toHaveBeenCalled();
  });

  it("clears notified when the next turn starts", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify } });
    const entered = gate();
    const release = gate();
    w.driver.runTurn.mockResolvedValueOnce(done).mockImplementationOnce(async () => {
      entered.open();
      await release.ready;
      return done;
    });
    const id = await w.start();
    await vi.waitFor(async () => expect((await state(w, id)).state).toBe("done"), {
      timeout: 4000,
    });
    await w.engine.steer(id, "다음 지시");
    await entered.ready;
    const middle = await state(w, id);
    expect(middle.state).toBe("running");
    expect(middle.notified ?? []).toEqual([]);
    expect(middle.stalledAt ?? null).toBeNull();
    release.open();
    await w.finished();
    expect(events(notify)).toEqual(["done", "done"]);
  });

  it("writes notify failures to events.jsonl and keeps the turn result", async () => {
    const notify = notifySpy([{ channel: "discord", detail: "HTTP 500" }]);
    const w = await world({ runner: { notify } });
    const id = await seedRole(w, null, null);
    await w.run(id);
    const s = await state(w, id);
    expect(s.state).toBe("done");
    expect(s.text).toBe(done.text);
    const errors = (await eventLines(w, id)).filter((line) => "notify_error" in line);
    expect(errors).toHaveLength(1);
    const error = errors[0]?.notify_error as Record<string, unknown>;
    expect(error).toMatchObject({ channel: "discord", event: "done", detail: "HTTP 500" });
    expect(Number.isNaN(Date.parse(String(error.at)))).toBe(false);
  });

  it("keeps the turn result when notify itself throws", async () => {
    const notify = vi.fn(async (): Promise<Failures> => {
      throw new Error("boom");
    });
    const w = await world({ runner: { notify } });
    const id = await seedRole(w, null, null);
    await w.run(id);
    const s = await state(w, id);
    expect(s.state).toBe("done");
    expect(s.text).toBe(done.text);
  });

  it("records the turn length in durations.json and lastTurnMs on done", async () => {
    const w = await world({ runner: { notify: notifySpy() } });
    const id = await seedRole(w, "리뷰", null);
    await w.run(id);
    const s = await state(w, id);
    expect(typeof s.lastTurnMs).toBe("number");
    const raw = JSON.parse(await readFile(durationsPath(w.store.home), "utf8")) as unknown;
    expect(Array.isArray(raw)).toBe(true);
    const entries = raw as { provider: string; role: string | null; ms: number; at: string }[];
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ provider: "gemini", role: "리뷰" });
    expect(entries[0]?.ms).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(entries[0]?.at ?? ""))).toBe(false);
  });

  it("does not record a duration for a failed turn", async () => {
    const w = await world({ runner: { notify: notifySpy() } });
    w.driver.runTurn.mockResolvedValueOnce({ ...done, outcome: "failed", error: "오류." });
    const id = await seedRole(w, null, null);
    await w.run(id);
    const raw = await readFile(durationsPath(w.store.home), "utf8").catch(() => "[]");
    expect(JSON.parse(raw)).toEqual([]);
  });
});

describe("runner approval notices", () => {
  it("notifies when pending approvals go from 0 to 1, once per such change", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify } });
    const second = gate<ApprovalDecision>();
    w.driver.runTurn.mockImplementationOnce(async ({ requestApproval }) => {
      await Promise.all([requestApproval(commandRequest), requestApproval(commandRequest)]);
      second.open(await requestApproval(commandRequest));
      return done;
    });
    const id = await w.start();
    const both = await pending(w.engine, id, 2);
    await severalPolls();
    expect(events(notify)).toEqual(["needs_permission"]);
    const n = notify.mock.calls[0]?.[0];
    expect(n?.jobId).toBe(id);

    for (const item of both) {
      await w.engine.answer(id, { requestId: item.id, decision: "allow", reason: null });
    }
    const [third] = await vi.waitFor(
      async () => {
        const status = await w.engine.status(id);
        expect(status.approvals).toHaveLength(1);
        expect(both.map((b) => b.id)).not.toContain(status.approvals[0]?.id);
        return status.approvals;
      },
      { timeout: 4000, interval: 10 },
    );
    await vi.waitFor(() =>
      expect(events(notify)).toEqual(["needs_permission", "needs_permission"]),
    );
    await w.engine.answer(id, { requestId: third?.id ?? "", decision: "allow", reason: null });
    await second.ready;
    await w.finished();
    expect(events(notify)).toEqual(["needs_permission", "needs_permission", "done"]);
    expect([...((await state(w, id)).notified ?? [])].sort()).toEqual(
      ["done", "needs_permission"].sort(),
    );
  });
});

describe("runner watch timer", () => {
  it("writes turnStartedAt and heartbeatAt at turn start and refreshes heartbeatAt", async () => {
    const w = await world({ runner: { notify: notifySpy(), heartbeatMs: 20 } });
    const entered = gate();
    const release = gate();
    w.driver.runTurn.mockImplementationOnce(async () => {
      entered.open();
      await release.ready;
      return done;
    });
    const id = await w.start();
    await entered.ready;
    const first = await state(w, id);
    expect(first.turnStartedAt).toBeDefined();
    expect(first.heartbeatAt).toBeDefined();
    expect(Date.parse(first.heartbeatAt ?? "")).toBeGreaterThanOrEqual(
      Date.parse(first.turnStartedAt ?? ""),
    );
    await vi.waitFor(
      async () => {
        const later = await state(w, id);
        expect(Date.parse(later.heartbeatAt ?? "")).toBeGreaterThan(
          Date.parse(first.heartbeatAt ?? ""),
        );
      },
      { timeout: 4000, interval: 10 },
    );
    release.open();
    await w.finished();
  });

  it("notifies stalled once per turn, sets stalledAt and keeps the job running", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify, heartbeatMs: 20 } });
    Object.assign(w.driver, { stallAfterMs: 30 });
    const release = gate();
    const entered = gate();
    w.driver.runTurn.mockImplementationOnce(async () => {
      entered.open();
      await release.ready;
      return done;
    });
    const id = await w.start();
    await entered.ready;
    await vi.waitFor(async () => expect((await state(w, id)).stalledAt).toBeTruthy(), {
      timeout: 4000,
      interval: 10,
    });
    await sleep(150);
    expect(events(notify)).toEqual(["stalled"]);
    const s = await state(w, id);
    expect(s.state).toBe("running");
    expect(s.notified).toContain("stalled");
    const status = await w.engine.status(id);
    expect(status.state).toBe("running");
    expect(status.health).toBe("stalled");
    expect(status.stalledAt).toBe(s.stalledAt);
    expect(w.driver.runTurn.mock.calls[0]?.[0].signal.aborted).toBe(false);

    release.open();
    await vi.waitFor(async () => expect((await state(w, id)).state).toBe("done"), {
      timeout: 4000,
    });
    expect(events(notify)).toEqual(["stalled", "done"]);

    // 다음 턴에서는 stalledAt을 비우고 다시 한 번 알린다.
    const again = gate();
    w.driver.runTurn.mockImplementationOnce(async () => {
      await again.ready;
      return done;
    });
    await w.engine.steer(id, "다음 지시");
    await vi.waitFor(() => expect(events(notify)).toEqual(["stalled", "done", "stalled"]), {
      timeout: 4000,
      interval: 10,
    });
    again.open();
    await w.finished();
    expect(events(notify)).toEqual(["stalled", "done", "stalled", "done"]);
  });
});

describe("runner with the real notifier", () => {
  const SECRET = "998877/SECRET-TOKEN-qwerty";
  const fetch500 = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;

  async function runWith(config: unknown) {
    let w!: World;
    const notify = (n: JobNotice) =>
      createNotifier(w.store.home, { fetch: fetch500, platform: "linux" })(n);
    w = await world({ runner: { notify } });
    const id = await seedRole(w, null, null);
    await writeFile(notifyConfigPath(w.store.home), JSON.stringify(config));
    await w.run(id);
    return { state: await state(w, id), lines: await eventLines(w, id) };
  }

  it("logs a Discord failure without the webhook URL", async () => {
    const { state: s, lines } = await runWith({
      discord_webhook_url: `https://discord.com/api/webhooks/${SECRET}`,
      quiet_under_seconds: 0,
    });
    expect(s.state).toBe("done");
    const errors = lines.filter((line) => "notify_error" in line);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.notify_error).toMatchObject({ channel: "discord", event: "done" });
    expect(JSON.stringify(lines)).not.toContain("SECRET-TOKEN");
  });

  it("logs a config failure without the webhook URL and keeps working", async () => {
    const { state: s, lines } = await runWith({
      discord_webhook_url: `https://evil.example.com/api/webhooks/${SECRET}`,
    });
    expect(s.state).toBe("done");
    const errors = lines.filter((line) => "notify_error" in line);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.notify_error).toMatchObject({ channel: "config", event: "done" });
    expect(JSON.stringify(lines)).not.toContain("SECRET-TOKEN");
  });
});
