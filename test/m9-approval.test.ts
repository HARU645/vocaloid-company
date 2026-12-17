import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalDesk } from "../src/engine/local/approval-desk.js";
import type { ApprovalDecision } from "../src/engine/local/driver.js";
import { acquireLock } from "../src/engine/local/lock.js";
import { initialState } from "../src/engine/local/runner.js";
import type { PendingApproval } from "../src/engine/types.js";
import {
  cancelled,
  closeWorlds,
  commandRequest,
  done,
  fileRequest,
  gate,
  pending,
  pendingApproval,
  severalPolls,
  type World,
  world,
} from "./m9-fixtures.js";

afterEach(closeWorlds);

const HOUR = 60 * 60 * 1000;

function desk(options: { timeoutMs?: number } = {}) {
  let time = Date.parse("2026-12-17T01:00:00.000Z");
  const saved: PendingApproval[][] = [];
  const save = vi.fn(async (list: PendingApproval[]) => {
    saved.push(structuredClone(list));
  });
  const instance = new ApprovalDesk({ save, now: () => time, ...options });
  return {
    desk: instance,
    save,
    saved,
    advance: (ms: number) => {
      time += ms;
    },
    /** 저장된 목록에 count개가 올라올 때까지 기다린다 */
    listed: (count: number) =>
      vi.waitFor(() => {
        const list = saved.at(-1) ?? [];
        expect(list).toHaveLength(count);
        return list;
      }),
  };
}

/** 답이 왔는지 기다리지 않고 볼 수 있게 감싼다 */
function watch(promise: Promise<ApprovalDecision>) {
  const seen: ApprovalDecision[] = [];
  void promise.then((decision) => seen.push(decision));
  return seen;
}

const turnOfEventLoop = () => new Promise((resolve) => setImmediate(resolve));

describe("ApprovalDesk", () => {
  it("lists the whole request with an ID and a one hour deadline, then waits", async () => {
    const d = desk();
    const long = { ...commandRequest, command: `echo ${"x".repeat(5000)} && del important` };
    const seen = watch(d.desk.request(long));
    const [item] = await d.listed(1);
    expect(item).toEqual({
      ...long,
      id: expect.stringMatching(/^req-[0-9a-f]{8}$/),
      requestedAt: "2026-12-17T01:00:00.000Z",
      expiresAt: "2026-12-17T02:00:00.000Z",
    });
    await turnOfEventLoop();
    expect(seen).toEqual([]);
  });

  it("removes the request from the saved list before the worker hears allow", async () => {
    const d = desk();
    const decision = d.desk.request(commandRequest);
    const seen = watch(decision);
    const [item] = await d.listed(1);
    const written = gate();
    d.save.mockImplementationOnce(async (list) => {
      await written.ready;
      d.saved.push(list);
    });
    const answered = d.desk.answer({ requestId: item?.id ?? "", decision: "allow", reason: null });
    await turnOfEventLoop();
    expect(seen).toEqual([]);
    written.open();
    expect(await answered).toBe(true);
    expect(await decision).toEqual({ decision: "allow" });
    expect(d.saved.at(-1)).toEqual([]);
    expect(d.desk.refusals).toEqual([]);
  });

  it("answers only the named request and ignores repeated or unknown answers", async () => {
    const d = desk();
    const first = watch(d.desk.request(commandRequest));
    const second = watch(d.desk.request({ ...commandRequest, command: "git push" }));
    const list = await d.listed(2);
    const [a, b] = list;
    expect(a?.id).not.toBe(b?.id);
    const allow = { requestId: a?.id ?? "", decision: "allow" as const, reason: null };
    expect(await d.desk.answer(allow)).toBe(true);
    await turnOfEventLoop();
    expect(first).toEqual([{ decision: "allow" }]);
    expect(second).toEqual([]);
    expect(d.saved.at(-1)).toEqual([b]);
    const writes = d.save.mock.calls.length;
    expect(await d.desk.answer({ ...allow, decision: "deny" })).toBe(false);
    expect(await d.desk.answer({ ...allow, requestId: "req-00000000" })).toBe(false);
    expect(d.save).toHaveBeenCalledTimes(writes);
    expect(d.desk.refusals).toEqual([]);
    expect(second).toEqual([]);
  });

  it.each([
    ["npm 설치는 안 됩니다", "npm 설치는 안 됩니다"],
    [null, "지휘자가 거절했습니다"],
  ])("records a denied command with reason %s", async (reason, recorded) => {
    const d = desk();
    const decision = d.desk.request(commandRequest);
    const [item] = await d.listed(1);
    await d.desk.answer({ requestId: item?.id ?? "", decision: "deny", reason });
    expect(await decision).toEqual({ decision: "deny", reason });
    expect(d.desk.refusals).toEqual([
      { kind: "command", target: commandRequest.command, reason: recorded },
    ]);
  });

  it("records every file of a denied file change", async () => {
    const d = desk();
    const decision = d.desk.request(fileRequest("/proj/a.txt", "/proj/b.txt"));
    const [item] = await d.listed(1);
    await d.desk.answer({ requestId: item?.id ?? "", decision: "deny", reason: "범위 밖" });
    await decision;
    expect(d.desk.refusals).toEqual([
      { kind: "write", target: "/proj/a.txt", reason: "범위 밖" },
      { kind: "write", target: "/proj/b.txt", reason: "범위 밖" },
    ]);
  });

  it("denies only the requests whose hour has passed", async () => {
    const d = desk();
    const old = d.desk.request(commandRequest);
    const oldSeen = watch(old);
    await d.listed(1);
    d.advance(HOUR / 2);
    const young = watch(d.desk.request({ ...commandRequest, command: "git push" }));
    await d.listed(2);
    d.advance(HOUR / 2 - 1);
    await d.desk.expire();
    await turnOfEventLoop();
    expect(oldSeen).toEqual([]);
    d.advance(2);
    await d.desk.expire();
    expect(await old).toEqual({ decision: "deny", reason: "1시간 안에 답이 없어 거절했습니다" });
    await turnOfEventLoop();
    expect(young).toEqual([]);
    expect(d.saved.at(-1)).toMatchObject([{ command: "git push" }]);
    expect(d.desk.refusals).toEqual([
      {
        kind: "command",
        target: commandRequest.command,
        reason: expect.stringContaining("답이 없어"),
      },
    ]);
  });

  it("honours a shorter timeout and says that nobody answered", async () => {
    const d = desk({ timeoutMs: 1000 });
    const decision = d.desk.request(commandRequest);
    const [item] = await d.listed(1);
    expect(item?.expiresAt).toBe("2026-12-17T01:00:01.000Z");
    d.advance(1001);
    await d.desk.expire();
    expect(await decision).toEqual({
      decision: "deny",
      reason: expect.stringContaining("답이 없어"),
    });
  });

  it("aborts waiting and later requests on close without recording refusals", async () => {
    const d = desk();
    const first = d.desk.request(commandRequest);
    const second = d.desk.request(fileRequest("/proj/a.txt"));
    const [item] = await d.listed(2);
    d.desk.close();
    expect(await first).toEqual({ decision: "aborted" });
    expect(await second).toEqual({ decision: "aborted" });
    expect(await d.desk.request(commandRequest)).toEqual({ decision: "aborted" });
    expect(
      await d.desk.answer({ requestId: item?.id ?? "", decision: "allow", reason: null }),
    ).toBe(false);
    expect(d.desk.refusals).toEqual([]);
  });

  it("denies with a reason, never allows, when the request cannot be saved", async () => {
    const d = desk();
    d.save.mockRejectedValueOnce(new Error("disk full"));
    expect(await d.desk.request(commandRequest)).toEqual({
      decision: "deny",
      reason: expect.stringMatching(/\S/),
    });
    void d.desk.request({ ...commandRequest, command: "git push" });
    await vi.waitFor(() => expect(d.saved.at(-1)).toMatchObject([{ command: "git push" }]));
    expect(d.saved.at(-1)).toHaveLength(1);
  });

  it("keeps the request answerable when saving the answer fails", async () => {
    const d = desk();
    const decision = d.desk.request(commandRequest);
    const seen = watch(decision);
    const [item] = await d.listed(1);
    const allow = { requestId: item?.id ?? "", decision: "allow" as const, reason: null };
    d.save.mockRejectedValueOnce(new Error("disk full"));
    await expect(d.desk.answer(allow)).rejects.toThrow();
    await turnOfEventLoop();
    expect(seen).toEqual([]);
    expect(await d.desk.answer(allow)).toBe(true);
    expect(await decision).toEqual({ decision: "allow" });
  });
});

/** 첫 턴이 requests를 한꺼번에 묻고, 답을 받은 뒤 release를 기다리는 작업 */
async function asking(w: World, requests = [commandRequest]) {
  const decisions: ApprovalDecision[] = [];
  w.driver.runTurn.mockImplementationOnce(async (input) => {
    input.onConversation("conversation-1");
    await Promise.all(
      requests.map(async (request, index) => {
        decisions[index] = await input.requestApproval(request);
      }),
    );
    if (decisions.some(({ decision }) => decision === "aborted")) return cancelled;
    await w.release.ready;
    return { ...done, refusals: [{ kind: "network", target: "example.com" }] };
  });
  return { id: await w.start(), decisions };
}

const allow = (requestId: string) => ({ requestId, decision: "allow" as const, reason: null });

describe("approval through the runner", () => {
  it("shows needs_permission, delivers allow and finishes", async () => {
    const w = await world();
    const { id, decisions } = await asking(w);
    const [item] = await pending(w.engine, id);
    expect(item).toMatchObject({ ...commandRequest, id: expect.stringMatching(/^req-/) });
    expect(Date.parse(item?.expiresAt ?? "") - Date.parse(item?.requestedAt ?? "")).toBe(HOUR);
    expect(await w.engine.result(id)).toMatchObject({ state: "needs_permission", text: null });
    // 파일에는 running으로 남아야 실행기가 죽었을 때 승인 대기가 함께 사라진다.
    expect(await w.store.readState(id)).toMatchObject({
      state: "running",
      approvals: [{ id: item?.id }],
    });
    expect(decisions).toEqual([]);
    expect(await w.engine.answer(id, allow(item?.id ?? ""))).toEqual({
      applied: true,
      decision: "allow",
      state: "running",
      approvals: [],
    });
    expect(await w.engine.status(id)).toMatchObject({ state: "running", approvals: [] });
    w.release.open();
    await w.finished();
    expect(decisions).toEqual([{ decision: "allow" }]);
    expect(await w.engine.result(id)).toMatchObject({
      state: "done",
      refusals: [{ kind: "network", target: "example.com" }],
    });
    expect(await w.store.readState(id)).toMatchObject({ approvals: [] });
    expect(await w.store.inbox(id)).toEqual([]);
  });

  it("gives the deny reason to the worker and appends it after the driver's refusals", async () => {
    const w = await world();
    const { id, decisions } = await asking(w);
    const [item] = await pending(w.engine, id);
    await w.engine.answer(id, {
      requestId: item?.id ?? "",
      decision: "deny",
      reason: "설치 금지",
    });
    w.release.open();
    await w.finished();
    expect(decisions).toEqual([{ decision: "deny", reason: "설치 금지" }]);
    expect((await w.engine.result(id)).refusals).toEqual([
      { kind: "network", target: "example.com" },
      { kind: "command", target: commandRequest.command, reason: "설치 금지" },
    ]);
  });

  it("leaves the other request waiting when one of two is answered", async () => {
    const w = await world();
    const other = { ...commandRequest, command: "git push" };
    const { id, decisions } = await asking(w, [commandRequest, other]);
    const list = await pending(w.engine, id, 2);
    const target = list.find(({ command }) => command === "git push");
    const rest = list.find(({ command }) => command !== "git push");
    const outcome = await w.engine.answer(id, allow(target?.id ?? ""));
    expect(outcome).toEqual({
      applied: true,
      decision: "allow",
      state: "needs_permission",
      approvals: [rest],
    });
    await severalPolls();
    expect(await w.engine.status(id)).toMatchObject({
      state: "needs_permission",
      approvals: [rest],
    });
    expect(decisions[0]).toBeUndefined();
    expect(decisions[1]).toEqual({ decision: "allow" });
  });

  it("rejects a second answer and an unknown ID, pointing to status", async () => {
    const w = await world();
    const { id } = await asking(w);
    const [item] = await pending(w.engine, id);
    const invalid = { code: "invalid_input", message: expect.stringContaining("status") };
    await expect(w.engine.answer(id, allow("req-00000000"))).rejects.toMatchObject(invalid);
    expect(await pending(w.engine, id)).toEqual([item]);
    await w.engine.answer(id, allow(item?.id ?? ""));
    await expect(w.engine.answer(id, allow(item?.id ?? ""))).rejects.toMatchObject(invalid);
    w.release.open();
    await w.finished();
    await expect(w.engine.answer(id, allow(item?.id ?? ""))).rejects.toMatchObject(invalid);
    expect(await w.store.inbox(id)).toEqual([]);
  });

  it("cancels a waiting turn as aborted, not denied or allowed", async () => {
    const w = await world();
    const { id, decisions } = await asking(w);
    const [item] = await pending(w.engine, id);
    expect(await w.engine.cancel(id)).toMatchObject({ state: "cancelled" });
    await w.finished();
    expect(decisions).toEqual([{ decision: "aborted" }]);
    expect(await w.engine.result(id)).toMatchObject({ state: "cancelled", refusals: [] });
    expect(await w.engine.status(id)).toMatchObject({ approvals: [] });
    await expect(w.engine.answer(id, allow(item?.id ?? ""))).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("does not treat a steer message as an answer", async () => {
    const w = await world();
    const { id, decisions } = await asking(w);
    const [item] = await pending(w.engine, id);
    expect(await w.engine.steer(id, "허용")).toEqual({ delivery: "queued" });
    await severalPolls();
    expect(decisions).toEqual([]);
    expect(await pending(w.engine, id)).toEqual([item]);
  });

  it("tells the conductor to answer the request before opening folders", async () => {
    const w = await world();
    const { id } = await asking(w);
    await pending(w.engine, id);
    // 도는 턴의 첫 지시는 턴이 끝날 때까지 inbox에 있다.
    const before = await w.store.inbox(id);
    await expect(
      w.engine.grant(id, { folders: [], domains: ["example.org"] }, "열기"),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("request_id"),
    });
    expect(await w.store.inbox(id)).toEqual(before);
  });

  it("denies after the timeout, records it and refuses a late answer", async () => {
    const w = await world({ runner: { approvalTimeoutMs: 300 } });
    const { id, decisions } = await asking(w);
    await vi.waitFor(() => expect(decisions).toHaveLength(1), { timeout: 4000 });
    expect(decisions).toEqual([{ decision: "deny", reason: expect.stringContaining("답이 없어") }]);
    expect(await w.engine.status(id)).toMatchObject({ state: "running", approvals: [] });
    w.release.open();
    await w.finished();
    expect(await w.engine.result(id)).toMatchObject({
      state: "done",
      refusals: expect.arrayContaining([
        {
          kind: "command",
          target: commandRequest.command,
          reason: expect.stringContaining("답이 없어"),
        },
      ]),
    });
  });

  it("keeps the request while progress and conversation updates are written", async () => {
    const w = await world();
    const progress = { lastTool: "shell", toolCalls: 7, lastActivityAt: null };
    const answered: ApprovalDecision[] = [];
    w.driver.runTurn.mockImplementationOnce(async (input) => {
      input.onProgress({ ...progress, toolCalls: 6 });
      const decision = input.requestApproval(commandRequest);
      input.onProgress(progress);
      input.onConversation("conversation-9");
      answered.push(await decision);
      return done;
    });
    const id = await w.start();
    const [item] = await pending(w.engine, id);
    // 진행 상황은 1초씩 모아 쓰므로 실제로 쓰인 뒤에 확인한다.
    await vi.waitFor(
      async () => expect((await w.store.readState(id))?.progress).toEqual(progress),
      {
        timeout: 4000,
      },
    );
    expect(await w.store.readState(id)).toMatchObject({
      conversationId: "conversation-9",
      approvals: [{ id: item?.id }],
    });
    expect(await pending(w.engine, id)).toEqual([item]);
    await w.engine.answer(id, allow(item?.id ?? ""));
    await w.finished();
    expect(answered).toEqual([{ decision: "allow" }]);
  });

  it("can be seen and answered by a restarted server", async () => {
    const w = await world();
    const { id, decisions } = await asking(w);
    const [item] = await pending(w.engine, id);
    const spawn = vi.fn();
    const restarted = w.server(spawn);
    expect(await pending(restarted, id)).toEqual([item]);
    await restarted.answer(id, allow(item?.id ?? ""));
    w.release.open();
    await w.finished();
    expect(decisions).toEqual([{ decision: "allow" }]);
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("approval answers on disk", () => {
  const answer = { requestId: "req-1a2b3c4d", decision: "deny" as const, reason: "이유" };

  it("stores an answer as an inbox file in the documented format", async () => {
    const w = await world();
    const { id } = await w.seed();
    const name = await w.store.addAnswer(id, answer);
    expect(name).toMatch(/-answer\.json$/);
    expect(await w.store.inbox(id)).toContainEqual({ name, kind: "answer" });
    const file = join(w.store.dir(id), "inbox", name);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      request_id: "req-1a2b3c4d",
      decision: "deny",
      reason: "이유",
    });
    expect(await w.store.readAnswer(id, name)).toEqual(answer);
  });

  it.each([
    { request_id: "req-1a2b3c4d", decision: "yes", reason: null },
    { decision: "allow", reason: null },
    { request_id: 1, decision: "allow", reason: null },
    { request_id: "req-1a2b3c4d", decision: "allow", reason: 3 },
  ])("reads the malformed answer %j as null", async (body) => {
    const w = await world();
    const { id } = await w.seed();
    const name = "00000000000001-000000-x-answer.json";
    await writeFile(join(w.store.dir(id), "inbox", name), JSON.stringify(body));
    expect(await w.store.readAnswer(id, name)).toBeNull();
  });

  it("removes a malformed answer and keeps waiting", async () => {
    const w = await world();
    const { id, decisions } = await asking(w);
    const [item] = await pending(w.engine, id);
    const name = "99999999999999-000000-x-answer.json";
    await writeFile(
      join(w.store.dir(id), "inbox", name),
      JSON.stringify({ request_id: item?.id, decision: "ALLOW_ALL", reason: null }),
    );
    const done = join(w.store.dir(id), "done");
    await vi.waitFor(async () => expect(await readdir(done)).toContain(name), { timeout: 4000 });
    expect((await w.store.inbox(id)).map((entry) => entry.name)).not.toContain(name);
    expect(decisions).toEqual([]);
    expect(await pending(w.engine, id)).toEqual([item]);
  });

  it("discards an ownerless answer left in the inbox before a turn", async () => {
    const w = await world();
    const { id } = await w.seed();
    const name = await w.store.addAnswer(id, answer);
    await w.run(id);
    expect(await w.store.inbox(id)).toEqual([]);
    expect(await readdir(join(w.store.dir(id), "done"))).toContain(name);
    expect(await w.engine.result(id)).toMatchObject({ state: "done", refusals: [] });
  });

  it("clears an answer that arrives too late for the watcher when the turn ends", async () => {
    // 감시자가 돌지 않게 해서 턴을 마치며 치우는 경로만 남긴다.
    const w = await world({ runner: { pollMs: 60_000 } });
    w.driver.runTurn.mockImplementationOnce(async (input) => {
      await w.store.addAnswer(input.job.id, answer);
      return done;
    });
    const id = await w.start();
    await w.finished();
    expect(await w.store.readState(id)).toMatchObject({ state: "done" });
    expect(await w.store.inbox(id)).toEqual([]);
  });

  it("returns after about five seconds when the runner has not taken the answer yet", async () => {
    const w = await world();
    const { job, id, first } = await w.seed();
    const item = pendingApproval();
    await w.store.writeState(id, {
      ...initialState(job),
      state: "running",
      taken: [first],
      approvals: [item],
    });
    const lock = await acquireLock(id);
    expect(lock).not.toBeNull();
    try {
      // 처리되지 않았으므로 성공으로 보이면 안 된다.
      expect(await w.engine.answer(id, { ...answer, requestId: item.id })).toEqual({
        applied: false,
        decision: null,
        state: "needs_permission",
        approvals: [item],
      });
      expect((await w.store.inbox(id)).map(({ kind }) => kind)).toContain("answer");
    } finally {
      await lock?.release();
    }
  }, 15_000);
});

describe("approvals without a live turn", () => {
  async function stale(state: "running" | "done") {
    const w = await world();
    const { job, id, first } = await w.seed();
    await w.store.writeState(id, {
      ...initialState(job),
      state,
      taken: [first],
      approvals: [pendingApproval()],
    });
    return { w, id };
  }

  it("reports a dead runner as failed with no pending approvals", async () => {
    const { w, id } = await stale("running");
    expect(await w.engine.status(id)).toMatchObject({ state: "failed", approvals: [] });
    await expect(w.engine.answer(id, allow("req-1a2b3c4d"))).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("clears the stale list from the file when the next runner recovers", async () => {
    const { w, id } = await stale("running");
    await w.run(id);
    expect(await w.store.readState(id)).toMatchObject({ state: "failed", approvals: [] });
    expect(w.driver.runTurn).not.toHaveBeenCalled();
  });

  it("does not report needs_permission for a finished job", async () => {
    const { w, id } = await stale("done");
    const lock = await acquireLock(id);
    try {
      expect(await w.engine.status(id)).toMatchObject({ state: "done", approvals: [] });
    } finally {
      await lock?.release();
    }
  });
});

/** state.json에 남은 끝난 요청의 기록. 칸 이름은 정해지지 않아 모양으로 찾는다 */
async function answeredRecords(w: World, id: string) {
  const state = (await w.store.readState(id)) as unknown as Record<string, unknown>;
  return Object.values(state)
    .flatMap((value) => (Array.isArray(value) ? value : []))
    .filter((item) => typeof item === "object" && item !== null && "by" in item);
}

describe("what became of an answer", () => {
  it("records who answered each request in state.json", async () => {
    const w = await world();
    const { id } = await asking(w);
    const [item] = await pending(w.engine, id);
    await w.engine.answer(id, {
      requestId: item?.id ?? "",
      decision: "deny",
      reason: null,
    });
    expect(await answeredRecords(w, id)).toEqual([
      { id: item?.id, decision: "deny", by: expect.stringMatching(/-answer\.json$/) },
    ]);
  });

  it("records a timeout with no answer file", async () => {
    const w = await world({ runner: { approvalTimeoutMs: 100 } });
    const { id, decisions } = await asking(w);
    await vi.waitFor(() => expect(decisions).toHaveLength(1), { timeout: 4000 });
    await vi.waitFor(async () =>
      expect(await answeredRecords(w, id)).toEqual([
        { id: expect.stringMatching(/^req-/), decision: "deny", by: null },
      ]),
    );
  });

  it("is still applied when the turn finishes right after the answer", async () => {
    const w = await world();
    w.driver.runTurn.mockImplementationOnce(async (input) => {
      await input.requestApproval(commandRequest);
      return done;
    });
    const id = await w.start();
    const [item] = await pending(w.engine, id);
    expect(await w.engine.answer(id, allow(item?.id ?? ""))).toMatchObject({
      applied: true,
      decision: "allow",
      approvals: [],
    });
  });

  it("lets only one of two servers with opposite answers succeed", async () => {
    // 두 답이 감시자의 한 번에 함께 보이게 간격을 늘린다. 따로 보여도 기대값은 같다.
    const w = await world({ runner: { pollMs: 250 } });
    const { id, decisions } = await asking(w);
    const [item] = await pending(w.engine, id);
    const requestId = item?.id ?? "";
    const results = await Promise.allSettled([
      w.server(vi.fn()).answer(id, allow(requestId)),
      w.server(vi.fn()).answer(id, { requestId, decision: "deny", reason: "안 됨" }),
    ]);
    await vi.waitFor(() => expect(decisions).toHaveLength(1));
    const used = decisions[0]?.decision;
    const outcomes = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const winners = outcomes.filter(({ applied }) => applied);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.decision).toBe(used);
    const asked = results.map((r, i) => ({ r, decision: i === 0 ? "allow" : "deny" }));
    const won = asked.find(({ r }) => r.status === "fulfilled" && r.value.applied);
    expect(won?.decision).toBe(used);
    for (const { r } of asked) {
      if (r === won?.r) continue;
      if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "invalid_input" });
      else expect(r.value).toMatchObject({ applied: false, decision: used });
    }
  });

  it("is not applied when a cancel came in first", async () => {
    const w = await world({ runner: { pollMs: 300 } });
    const { id, decisions } = await asking(w);
    const [item] = await pending(w.engine, id);
    await w.store.addCancel(id);
    const outcome = await w.engine
      .answer(id, allow(item?.id ?? ""))
      .catch((error: { code?: string }) => error);
    await w.finished();
    expect(decisions).toEqual([{ decision: "aborted" }]);
    if ("code" in outcome) expect(outcome.code).toBe("invalid_input");
    else expect(outcome).toMatchObject({ applied: false, decision: null, state: "cancelled" });
  });

  it("is not applied when the turn ended without taking it", async () => {
    const w = await world();
    const { job, id, first } = await w.seed();
    const item = pendingApproval();
    const running = { ...initialState(job), state: "running" as const, taken: [first] };
    await w.store.writeState(id, { ...running, approvals: [item] });
    const lock = await acquireLock(id);
    try {
      const answered = w.engine.answer(id, allow(item.id));
      await vi.waitFor(async () =>
        expect((await w.store.inbox(id)).map(({ kind }) => kind)).toContain("answer"),
      );
      await w.store.writeState(id, { ...running, state: "done", approvals: [] });
      expect(await answered).toEqual({
        applied: false,
        decision: null,
        state: "done",
        approvals: [],
      });
    } finally {
      await lock?.release();
    }
  }, 15_000);
});
