import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalDesk } from "../src/engine/local/approval-desk.js";
import type { LiveInstruction, TurnInput, TurnOutcome } from "../src/engine/local/driver.js";
import { InboxWatcher } from "../src/engine/local/inbox-watcher.js";
import { JobStore } from "../src/engine/local/job-store.js";
import { LocalEngine } from "../src/engine/local/local-engine.js";
import { initialState } from "../src/engine/local/runner.js";
import { StateWriter } from "../src/engine/local/state-writer.js";
import {
  cancelled,
  closeWorlds,
  done,
  gate,
  pendingApproval,
  severalPolls,
  sleep,
  type World,
  world,
} from "./m9-fixtures.js";

afterEach(closeWorlds);

const UNCERTAIN_NOTE =
  "[아래 지시는 앞 턴에 이미 전달됐을 수 있습니다. 대화에 있고 처리했으면 다시 하지 말고 남은 일만 하세요.]";

/** 첫 턴이 지시를 받을 수 있게 열어 두고 release를 기다리는 작업 */
async function steerable(
  w: World,
  options: {
    accept?: boolean;
    outcome?: (received: readonly LiveInstruction[]) => TurnOutcome;
  } = {},
) {
  const received: LiveInstruction[] = [];
  const takenWhenCalled: string[][] = [];
  const entered = gate<TurnInput>();
  w.driver.runTurn.mockImplementationOnce(async (input) => {
    input.onConversation("conversation-1");
    input.onSteerable(async (instruction) => {
      takenWhenCalled.push((await w.store.readState(input.job.id))?.taken ?? []);
      received.push(instruction);
      return options.accept ?? true;
    });
    entered.open(input);
    await w.release.ready;
    input.onSteerable(null);
    return options.outcome?.(received) ?? done;
  });
  const id = await w.start();
  const input = await entered.ready;
  const got = (count: number) =>
    vi.waitFor(() => expect(received).toHaveLength(count), { timeout: 4000 });
  return { id, input, received, takenWhenCalled, got };
}

const texts = (list: readonly LiveInstruction[]) => list.map(({ text }) => text);
const count = (text: string, part: string) => text.split(part).length - 1;

describe("live instructions", () => {
  it("delivers into the running turn once, recorded before the CLI gets it", async () => {
    const w = await world({ liveSteer: true });
    const t = await steerable(w);
    const first = (await w.store.readState(t.id))?.taken ?? [];
    expect(await w.engine.steer(t.id, "추가 지시")).toEqual({ delivery: "applied" });
    await t.got(1);
    expect(texts(t.received)).toEqual(["추가 지시"]);
    const taken = (await w.store.readState(t.id))?.taken ?? [];
    expect(taken).toHaveLength(2);
    expect(taken).toEqual(expect.arrayContaining(first));
    expect(t.takenWhenCalled).toEqual([taken]);
    w.release.open();
    await w.finished();
    expect(w.turns()).toHaveLength(1);
    expect(await w.store.inbox(t.id)).toEqual([]);
    expect((await readdir(join(w.store.dir(t.id), "done"))).sort()).toEqual([...taken].sort());
  });

  it("delivers several instructions in the order they were sent", async () => {
    const w = await world({ liveSteer: true });
    const t = await steerable(w);
    for (const text of ["하나", "둘", "셋"]) await w.store.addPrompt(t.id, text);
    await t.got(3);
    await severalPolls();
    expect(texts(t.received)).toEqual(["하나", "둘", "셋"]);
    w.release.open();
    await w.finished();
    expect(w.turns()).toHaveLength(1);
  });

  it("answers applied for a finished job, which starts a new turn", async () => {
    const w = await world({ liveSteer: true });
    const id = await w.start();
    await w.finished();
    expect(await w.engine.steer(id, "이어서")).toEqual({ delivery: "applied" });
    await w.finished();
    expect(w.turns().map(({ prompt }) => prompt)).toEqual(["첫 지시", "이어서"]);
  });

  it("answers queued when the turn never becomes steerable", async () => {
    const w = await world({ liveSteer: true });
    const entered = gate();
    w.driver.runTurn.mockImplementationOnce(async () => {
      entered.open();
      await w.release.ready;
      return done;
    });
    const id = await w.start();
    await entered.ready;
    expect(await w.engine.steer(id, "나중 지시")).toEqual({ delivery: "queued" });
    w.release.open();
    await w.finished();
    expect(w.turns().map(({ prompt }) => prompt)).toEqual(["첫 지시", "나중 지시"]);
  }, 10_000);

  it("holds refused instructions until the driver offers steer again", async () => {
    const w = await world({ liveSteer: true });
    const t = await steerable(w, { accept: false });
    await w.store.addPrompt(t.id, "A");
    await t.got(1);
    await w.store.addPrompt(t.id, "B");
    await severalPolls();
    expect(texts(t.received)).toEqual(["A"]);
    const later: string[] = [];
    t.input.onSteerable(async ({ text }) => {
      later.push(text);
      return true;
    });
    await vi.waitFor(() => expect(later).toEqual(["A", "B"]), { timeout: 4000 });
    w.release.open();
    await w.finished();
    expect(w.turns()).toHaveLength(1);
  });

  it("runs a refused instruction exactly once in the next turn", async () => {
    const w = await world({ liveSteer: true });
    const t = await steerable(w, { accept: false });
    await w.store.addPrompt(t.id, "거절된 지시");
    await t.got(1);
    w.release.open();
    await w.finished();
    expect(w.turns().map(({ prompt, conversationId }) => ({ prompt, conversationId }))).toEqual([
      { prompt: "첫 지시", conversationId: null },
      { prompt: "거절된 지시", conversationId: "conversation-1" },
    ]);
    expect(await w.store.inbox(t.id)).toEqual([]);
  });

  it("sends an unconfirmed instruction once more, with the warning only before it", async () => {
    const w = await world({ liveSteer: true });
    const entered = gate<TurnInput>();
    const received: LiveInstruction[] = [];
    const closed = gate();
    w.driver.runTurn.mockImplementationOnce(async (input) => {
      input.onConversation("conversation-1");
      input.onSteerable(async (instruction) => {
        received.push(instruction);
        return true;
      });
      entered.open(input);
      await w.release.ready;
      input.onSteerable(null);
      closed.open();
      // 더 받지 않게 된 뒤에 온 지시도 다음 턴으로 가야 한다.
      await w.store.addPrompt(input.job.id, "새 지시");
      await severalPolls();
      return { ...done, unconfirmed: received.map(({ id }) => id) };
    });
    const id = await w.start();
    await entered.ready;
    await w.store.addPrompt(id, "확인 안 된 지시");
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 4000 });
    w.release.open();
    await closed.ready;
    await w.finished();
    expect(texts(received)).toEqual(["확인 안 된 지시"]);
    expect(w.turns()).toHaveLength(2);
    const prompt = w.turns()[1]?.prompt ?? "";
    expect(count(prompt, "확인 안 된 지시")).toBe(1);
    expect(count(prompt, "새 지시")).toBe(1);
    expect(count(prompt, UNCERTAIN_NOTE)).toBe(1);
    expect(prompt.indexOf(UNCERTAIN_NOTE)).toBeLessThan(prompt.indexOf("확인 안 된 지시"));
    expect(prompt.indexOf("확인 안 된 지시")).toBeLessThan(prompt.indexOf("새 지시"));
    expect(await w.store.inbox(id)).toEqual([]);
    expect((await w.store.readState(id))?.uncertain ?? []).toEqual([]);
  });

  it("keeps the warning when another runner picks up the unconfirmed instruction", async () => {
    const w = await world({ liveSteer: true });
    const { job, id, first } = await w.seed();
    await w.store.archive(id, [first]);
    const name = await w.store.addPrompt(id, "남은 지시");
    await w.store.writeState(id, {
      ...initialState(job),
      state: "done",
      conversationId: "conversation-1",
      taken: [first],
      uncertain: [name],
    });
    await w.run(id);
    expect(w.turns()).toHaveLength(1);
    expect(w.turns()[0]?.prompt).toContain(UNCERTAIN_NOTE);
    expect(w.turns()[0]?.prompt).toContain("남은 지시");
  });

  it("drops a delivered instruction with the cancelled turn, even if unconfirmed", async () => {
    const w = await world({ liveSteer: true });
    const t = await steerable(w, {
      outcome: (received) => ({ ...cancelled, unconfirmed: received.map(({ id }) => id) }),
    });
    await w.store.addPrompt(t.id, "버릴 지시");
    await t.got(1);
    await w.store.addCancel(t.id);
    w.release.open();
    await w.finished();
    expect(w.turns()).toHaveLength(1);
    expect(await w.store.inbox(t.id)).toEqual([]);
  });

  it("hands nothing to a turn after cancel and runs the later instruction next", async () => {
    const w = await world({ liveSteer: true });
    const received: string[] = [];
    const entered = gate();
    w.driver.runTurn.mockImplementationOnce(async (input) => {
      input.onConversation("conversation-1");
      input.onSteerable(async ({ text }) => {
        received.push(text);
        return true;
      });
      const stopped = gate();
      input.signal.addEventListener("abort", () => stopped.open(), { once: true });
      entered.open();
      await stopped.ready;
      await severalPolls();
      return cancelled;
    });
    const id = await w.start();
    await entered.ready;
    await w.store.addCancel(id);
    await w.store.addPrompt(id, "중단 뒤 지시");
    await w.finished();
    expect(received).toEqual([]);
    expect(w.turns().map(({ prompt }) => prompt)).toEqual(["첫 지시", "중단 뒤 지시"]);
  });

  it("keeps an instruction that opens permissions, and all after it, for the next turn", async () => {
    const w = await world({ liveSteer: true });
    const t = await steerable(w);
    const grants = { folders: [], domains: ["example.org"] };
    await w.store.addPrompt(t.id, "앞 지시");
    await w.store.addPrompt(t.id, "권한 지시", grants);
    await w.store.addPrompt(t.id, "뒤 지시");
    await t.got(1);
    await severalPolls();
    expect(texts(t.received)).toEqual(["앞 지시"]);
    w.release.open();
    await w.finished();
    expect(w.turns()).toHaveLength(2);
    const next = w.turns()[1];
    expect(next?.grants.domains).toEqual(["example.org"]);
    expect(next?.prompt).not.toContain("앞 지시");
    expect(next?.prompt).toMatch(/권한 지시[\s\S]*뒤 지시/);
  });

  it("does not replay a delivered instruction after the runner died", async () => {
    const w = await world({ liveSteer: true });
    const { job, id, first } = await w.seed();
    const second = await w.store.addPrompt(id, "넘긴 지시");
    await w.store.writeState(id, {
      ...initialState(job),
      state: "running",
      taken: [first, second],
    });
    await w.run(id);
    expect(w.driver.runTurn).not.toHaveBeenCalled();
    expect(await w.store.inbox(id)).toEqual([]);
    expect(await w.engine.status(id)).toMatchObject({ state: "failed" });
  });
});

async function watcher(w: World) {
  const { job, id, first } = await w.seed();
  const desk = new ApprovalDesk({ save: async () => undefined });
  const answer = vi.spyOn(desk, "answer");
  const onCancel = vi.fn();
  const saveTaken = vi.fn(async (_names: string[]) => undefined);
  const steer = vi.fn(async (_instruction: LiveInstruction) => true);
  const make = () =>
    new InboxWatcher({
      store: w.store,
      jobId: id,
      initial: [first],
      pollMs: 10,
      desk,
      onCancel,
      saveTaken,
    });
  return { job, id, first, desk, answer, onCancel, saveTaken, steer, make };
}

const allow = { requestId: "req-1a2b3c4d", decision: "allow" as const, reason: null };

describe("InboxWatcher", () => {
  it("handles a cancel before an answer seen at the same time, and only once", async () => {
    const w = await world();
    const f = await watcher(w);
    await w.store.addCancel(f.id);
    await w.store.addAnswer(f.id, allow);
    await w.store.addPrompt(f.id, "뒤 지시");
    const instance = f.make();
    instance.setSteer(f.steer);
    instance.start();
    await vi.waitFor(() => expect(f.onCancel).toHaveBeenCalled());
    await severalPolls();
    await instance.stop();
    expect(f.onCancel).toHaveBeenCalledTimes(1);
    expect(f.answer).not.toHaveBeenCalled();
    expect(f.steer).not.toHaveBeenCalled();
  });

  it("ignores a cancel that belongs to an earlier turn", async () => {
    const w = await world();
    const { id } = await w.seed();
    await w.store.addCancel(id);
    const later = await w.store.addPrompt(id, "중단 뒤 지시");
    const onCancel = vi.fn();
    const instance = new InboxWatcher({
      store: w.store,
      jobId: id,
      initial: [later],
      pollMs: 10,
      desk: new ApprovalDesk({ save: async () => undefined }),
      onCancel,
      saveTaken: async () => undefined,
    });
    instance.start();
    await severalPolls();
    await instance.stop();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("does not hand over an instruction it could not record first", async () => {
    const w = await world();
    const f = await watcher(w);
    f.saveTaken.mockRejectedValue(new Error("disk full"));
    const name = await w.store.addPrompt(f.id, "추가");
    const instance = f.make();
    instance.setSteer(f.steer);
    instance.start();
    await vi.waitFor(() => expect(f.saveTaken).toHaveBeenCalled());
    await severalPolls();
    expect(f.steer).not.toHaveBeenCalled();
    f.saveTaken.mockResolvedValue(undefined);
    await vi.waitFor(() => expect(f.steer).toHaveBeenCalled());
    await severalPolls();
    await instance.stop();
    expect(f.steer).toHaveBeenCalledTimes(1);
    expect([...instance.taken]).toEqual([f.first, name]);
  });

  it("answers in order, archives, and retries an answer the desk could not save", async () => {
    const w = await world();
    const f = await watcher(w);
    f.answer.mockRejectedValueOnce(new Error("disk full")).mockResolvedValue(true);
    const one = await w.store.addAnswer(f.id, allow);
    const two = await w.store.addAnswer(f.id, { ...allow, requestId: "req-00000002" });
    const instance = f.make();
    instance.start();
    await vi.waitFor(async () => {
      expect((await w.store.inbox(f.id)).filter(({ kind }) => kind === "answer")).toEqual([]);
    });
    await instance.stop();
    const asked = f.answer.mock.calls.map(([value]) => value.requestId);
    expect(asked.filter((id) => id === "req-1a2b3c4d").length).toBeGreaterThanOrEqual(2);
    expect(asked).toContain("req-00000002");
    expect(asked[0]).toBe("req-1a2b3c4d");
    expect(await readdir(join(w.store.dir(f.id), "done"))).toEqual(
      expect.arrayContaining([one, two]),
    );
  });

  it("touches nothing after stop", async () => {
    const w = await world();
    const f = await watcher(w);
    const instance = f.make();
    instance.setSteer(f.steer);
    instance.start();
    await instance.stop();
    await w.store.addCancel(f.id);
    await w.store.addAnswer(f.id, allow);
    await w.store.addPrompt(f.id, "늦은 지시");
    await severalPolls();
    expect(f.onCancel).not.toHaveBeenCalled();
    expect(f.answer).not.toHaveBeenCalled();
    expect(f.steer).not.toHaveBeenCalled();
    expect(await w.store.inbox(f.id)).toHaveLength(4);
  });
});

async function writer(w: World) {
  const { job, id, first } = await w.seed();
  const state = { ...initialState(job), state: "running" as const, taken: [first] };
  await w.store.writeState(id, state);
  return { id, first, state, writer: new StateWriter(w.store, id, state) };
}

const progress = { lastTool: "shell", toolCalls: 3, lastActivityAt: "2026-12-17T01:00:00.000Z" };

describe("StateWriter", () => {
  it("does not roll back approvals or taken when progress is written later", async () => {
    const w = await world();
    const f = await writer(w);
    const approvals = [pendingApproval()];
    f.writer.progress({ ...progress, toolCalls: 1 });
    await f.writer.update({ taken: [f.first, "second"] });
    f.writer.progress(progress);
    await f.writer.update({ approvals });
    expect(await w.store.readState(f.id)).toMatchObject({ approvals, taken: [f.first, "second"] });
    await vi.waitFor(
      async () => expect((await w.store.readState(f.id))?.progress).toEqual(progress),
      { timeout: 4000 },
    );
    expect(await w.store.readState(f.id)).toMatchObject({ approvals, taken: [f.first, "second"] });
    expect(await f.writer.stop()).toMatchObject({
      progress,
      approvals,
      taken: [f.first, "second"],
    });
  });

  it("returns the latest progress from stop even if it was not flushed yet", async () => {
    const w = await world();
    const f = await writer(w);
    f.writer.progress(progress);
    expect(await f.writer.stop()).toMatchObject({ progress });
  });

  it("moves updatedAt on every write", async () => {
    const w = await world();
    const { job, id } = await w.seed();
    const old = { ...initialState(job), updatedAt: "2026-01-01T00:00:00.000Z" };
    await w.store.writeState(id, old);
    const instance = new StateWriter(w.store, id, old);
    await instance.update({ conversationId: "conversation-1" });
    const written = await w.store.readState(id);
    expect(written).toMatchObject({ conversationId: "conversation-1" });
    expect(Date.parse(written?.updatedAt ?? "")).toBeGreaterThan(Date.parse(old.updatedAt));
    await instance.stop();
  });

  it("throws when the state cannot be written and keeps working afterwards", async () => {
    const w = await world();
    const f = await writer(w);
    const dir = w.store.dir(f.id);
    await rename(dir, `${dir}.away`);
    await expect(f.writer.update({ approvals: [pendingApproval()] })).rejects.toThrow();
    await rm(dir, { recursive: true, force: true });
    await rename(`${dir}.away`, dir);
    await f.writer.update({ conversationId: "after" });
    expect(await w.store.readState(f.id)).toMatchObject({ conversationId: "after" });
    await f.writer.stop();
  });
});

describe("applied means the driver accepted it", () => {
  async function accepting(w: World, respond: () => Promise<boolean>) {
    const entered = gate();
    w.driver.runTurn.mockImplementationOnce(async (input) => {
      input.onConversation("conversation-1");
      input.onSteerable(respond);
      entered.open();
      await w.release.ready;
      input.onSteerable(null);
      return done;
    });
    const id = await w.start();
    await entered.ready;
    return id;
  }

  /** state.json의 delivered. 타입에 아직 없어도 읽는다 */
  const delivered = async (w: World, id: string) =>
    ((await w.store.readState(id)) as { delivered?: string[] } | null)?.delivered ?? [];

  it("does not answer applied before a slow driver returns", async () => {
    const w = await world({ liveSteer: true });
    let accepted = false;
    const id = await accepting(w, async () => {
      await sleep(600);
      accepted = true;
      return true;
    });
    expect(await w.engine.steer(id, "추가")).toEqual({ delivery: "applied" });
    expect(accepted).toBe(true);
    expect(await delivered(w, id)).toHaveLength(1);
  });

  it("answers queued when the driver refuses", async () => {
    const w = await world({ liveSteer: true });
    const id = await accepting(w, async () => false);
    expect(await w.engine.steer(id, "추가")).toEqual({ delivery: "queued" });
    expect(await delivered(w, id)).toEqual([]);
  }, 10_000);

  it("answers queued, not an error, when the state cannot be read after sending", async () => {
    const w = await world({ liveSteer: true });
    const id = await accepting(w, async () => true);
    const store = new JobStore(w.store.home);
    const engine = new LocalEngine({ store, drivers: [w.driver], spawnRunner: vi.fn() });
    let sent = false;
    const add = store.addPrompt.bind(store);
    vi.spyOn(store, "addPrompt").mockImplementation(async (...args) => {
      const name = await add(...args);
      sent = true;
      return name;
    });
    const read = store.readState.bind(store);
    vi.spyOn(store, "readState").mockImplementation(async (jobId) => {
      if (sent) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
      return read(jobId);
    });
    expect(await engine.steer(id, "추가")).toEqual({ delivery: "queued" });
    expect(sent).toBe(true);
  }, 10_000);
});

describe("a cancel that arrives while the watcher is working", () => {
  it("stops before the next approval answer", async () => {
    const w = await world();
    const f = await watcher(w);
    await w.store.addAnswer(f.id, allow);
    await w.store.addAnswer(f.id, { ...allow, requestId: "req-00000002" });
    f.answer.mockImplementation(async () => {
      await w.store.addCancel(f.id);
      return true;
    });
    const instance = f.make();
    instance.start();
    await vi.waitFor(() => expect(f.onCancel).toHaveBeenCalled());
    await severalPolls();
    await instance.stop();
    expect(f.answer.mock.calls.map(([value]) => value.requestId)).toEqual(["req-1a2b3c4d"]);
    expect(f.onCancel).toHaveBeenCalledTimes(1);
  });

  it("stops before the first instruction when it came with an answer", async () => {
    const w = await world();
    const f = await watcher(w);
    await w.store.addAnswer(f.id, allow);
    await w.store.addPrompt(f.id, "지시");
    f.answer.mockImplementation(async () => {
      await w.store.addCancel(f.id);
      return true;
    });
    const instance = f.make();
    instance.setSteer(f.steer);
    instance.start();
    await vi.waitFor(() => expect(f.onCancel).toHaveBeenCalled());
    await severalPolls();
    await instance.stop();
    expect(f.steer).not.toHaveBeenCalled();
  });

  it("stops before the next instruction", async () => {
    const w = await world();
    const f = await watcher(w);
    await w.store.addPrompt(f.id, "하나");
    await w.store.addPrompt(f.id, "둘");
    f.steer.mockImplementation(async () => {
      await w.store.addCancel(f.id);
      return true;
    });
    const instance = f.make();
    instance.setSteer(f.steer);
    instance.start();
    await vi.waitFor(() => expect(f.onCancel).toHaveBeenCalled());
    await severalPolls();
    await instance.stop();
    expect(texts(f.steer.mock.calls.map(([value]) => value))).toEqual(["하나"]);
  });
});
