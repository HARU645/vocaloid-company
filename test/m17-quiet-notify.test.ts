// M17: 지휘자가 이미 처리한 일은 알리지 않고, 함께 맡긴 일은 다 끝난 뒤 한 번에 알린다.
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobRecord } from "../src/engine/local/job-store.js";
import { initialState } from "../src/engine/local/runner.js";
import type { JobNotice } from "../src/engine/types.js";
import { readNotifyConfig } from "../src/notify/config.js";
import { formatNotice } from "../src/notify/message.js";
import { FakeEngine } from "./fake-engine.js";
import { connectTools, temporaryDir } from "./m2-fixtures.js";
import {
  closeWorlds,
  commandRequest,
  done,
  gate,
  pending,
  sleep,
  type World,
  world,
} from "./m9-fixtures.js";

afterEach(closeWorlds);

type Failures = { channel: string; detail: string }[];
const GRACE = 300;

function notifySpy() {
  return vi.fn(async (_notice: JobNotice): Promise<Failures> => []);
}

/** 실행기 없이 묶음에 든 작업을 만든다. */
async function seedBatch(w: World, batch: string | null, title: string) {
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
    role: null,
    batch,
    cliVersion: "1.5.0",
    createdAt: new Date().toISOString(),
  };
  await w.store.create(job, "지시");
  return job.id;
}

describe("approval notices wait for the conductor", () => {
  it("sends nothing when the conductor answers within the grace time", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify, noticeGraceMs: GRACE } });
    w.driver.runTurn.mockImplementationOnce(async ({ requestApproval }) => {
      await requestApproval(commandRequest);
      return done;
    });
    const id = await w.start();
    const [item] = await pending(w.engine, id);
    await w.engine.answer(id, { requestId: item?.id ?? "", decision: "allow", reason: null });
    await w.finished();
    expect(notify.mock.calls.map(([n]) => n.event)).not.toContain("needs_permission");
  });

  it("sends needs_permission when nobody answers within the grace time", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify, noticeGraceMs: GRACE } });
    const answered = gate();
    w.driver.runTurn.mockImplementationOnce(async ({ requestApproval }) => {
      await requestApproval(commandRequest);
      answered.open();
      return done;
    });
    const id = await w.start();
    const [item] = await pending(w.engine, id);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(notify.mock.calls[0]?.[0].event).toBe("needs_permission");
    await w.engine.answer(id, { requestId: item?.id ?? "", decision: "allow", reason: null });
    await answered.ready;
    await w.finished();
  });
});

describe("finished notices skip collected results", () => {
  it("sends nothing when the conductor collects the result within the grace time", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify, noticeGraceMs: GRACE } });
    const id = await w.start();
    await vi.waitFor(async () => expect((await w.engine.result(id)).state).toBe("done"), {
      timeout: 3000,
      interval: 10,
    });
    await w.finished();
    expect(notify).not.toHaveBeenCalled();
  });

  it("sends done when nobody collects the result", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify, noticeGraceMs: GRACE } });
    const id = await w.start();
    await w.finished();
    expect(notify.mock.calls.map(([n]) => [n.event, n.jobId])).toEqual([["done", id]]);
  });

  it("does not count a result read while the job was running", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify, noticeGraceMs: GRACE } });
    const release = gate();
    w.driver.runTurn.mockImplementationOnce(async () => {
      await release.ready;
      return done;
    });
    const id = await w.start();
    expect((await w.engine.result(id)).state).toBe("running");
    release.open();
    await w.finished();
    expect(notify.mock.calls.map(([n]) => n.event)).toEqual(["done"]);
  });
});

describe("batches are notified once", () => {
  it("sends one group notice after every member finished", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify } });
    const batch = randomUUID();
    const a = await seedBatch(w, batch, "리뷰");
    const b = await seedBatch(w, batch, "리뷰");
    const c = await seedBatch(w, batch, "리뷰");
    await w.run(a);
    await w.run(b);
    expect(notify).not.toHaveBeenCalled();
    await w.run(c);
    expect(notify).toHaveBeenCalledTimes(1);
    const n = notify.mock.calls[0]?.[0];
    expect(n?.group?.map((m) => m.jobId).sort()).toEqual([a, b, c].sort());
    expect(formatNotice(n as JobNotice).title).toBe("[완료] 리뷰 3건");
  });

  it("sends once when the last members finish together", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify } });
    const batch = randomUUID();
    const ids = [await seedBatch(w, batch, "리뷰"), await seedBatch(w, batch, "리뷰")];
    await Promise.all(ids.map((id) => w.run(id)));
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("leaves out collected members and sends a single notice for the one left", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify } });
    const batch = randomUUID();
    const a = await seedBatch(w, batch, "리뷰 A");
    const b = await seedBatch(w, batch, "리뷰 B");
    await w.run(a);
    await w.engine.result(a);
    await w.run(b);
    expect(notify.mock.calls.map(([n]) => [n.jobId, n.group])).toEqual([[b, undefined]]);
  });

  it("sends nothing when every member was collected", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify } });
    const batch = randomUUID();
    const a = await seedBatch(w, batch, "리뷰");
    const b = await seedBatch(w, batch, "리뷰");
    await w.run(a);
    await w.engine.result(a);
    await w.run(b);
    await w.engine.result(b);
    // b의 실행기는 이미 끝났으므로 grace 0에서는 받아 가기 전에 보낸다. 받아 간 뒤 같은 턴은 다시 알리지 않는다.
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0].jobId).toBe(b);
  });

  it("notifies each member alone when grouping is off", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify, groupBatches: false } });
    const batch = randomUUID();
    const a = await seedBatch(w, batch, "리뷰");
    const b = await seedBatch(w, batch, "리뷰");
    await w.run(a);
    await w.run(b);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("names failures in the group title", () => {
    const base: JobNotice = {
      event: "failed",
      jobId: "vc-1",
      provider: "codex",
      role: "reviewer-gpt",
      title: "리뷰",
      elapsedMs: 65_000,
      error: "x",
      lastActivityAt: null,
      at: new Date().toISOString(),
    };
    const text = formatNotice({
      ...base,
      group: [
        { jobId: "vc-1", provider: "codex", role: "reviewer-gpt", title: "리뷰", state: "failed" },
        { jobId: "vc-2", provider: "gemini", role: null, title: "리뷰", state: "done" },
      ],
    });
    expect(text.title).toBe("[실패] 리뷰 2건 중 1건 실패");
    expect(text.body).toContain("codex, reviewer-gpt · 실패");
    expect(text.body).toContain("gemini · 완료");
    expect(text.body).toContain("1분 5초");
  });
});

describe("assign tools put several jobs in one batch", () => {
  it("gives assign_same and assign_many one batch per call and assign none", async () => {
    const engine = new FakeEngine();
    const call = await connectTools(engine, { rolesDir: await temporaryDir() });
    const cwd = process.cwd();
    const batches = () => [...engine.jobs.values()].map((job) => job.input.batch);

    await call("assign_same", {
      prompt: "검토",
      cwd,
      workers: [{ provider: "codex" }, { provider: "claude" }],
    });
    const same = batches();
    expect(same[0]).toBeTruthy();
    expect(new Set(same).size).toBe(1);

    engine.jobs.clear();
    await call("assign_many", {
      items: [
        { provider: "codex", prompt: "가", cwd },
        { provider: "claude", prompt: "나", cwd },
      ],
    });
    const many = batches();
    expect(many[0]).toBeTruthy();
    expect(many[0]).not.toBe(same[0]);
    expect(new Set(many).size).toBe(1);

    engine.jobs.clear();
    await call("assign_many", { items: [{ provider: "codex", prompt: "가", cwd }] });
    await call("assign", { provider: "codex", prompt: "다", cwd });
    expect(batches()).toEqual([undefined, undefined]);
  });
});

describe("notify.json timing fields", () => {
  it("defaults to a 90 second grace and grouping on", async () => {
    const home = await mkdtemp(join(tmpdir(), "vc-m17-"));
    await writeFile(join(home, "notify.json"), "{}");
    const read = await readNotifyConfig(home);
    expect(read.kind === "ok" && [read.config.seenGraceMs, read.config.groupBatches]).toEqual([
      90_000,
      true,
    ]);
  });

  it("reads seen_grace_seconds and group_batches", async () => {
    const home = await mkdtemp(join(tmpdir(), "vc-m17-"));
    await writeFile(
      join(home, "notify.json"),
      JSON.stringify({ seen_grace_seconds: 0, group_batches: false }),
    );
    const read = await readNotifyConfig(home);
    expect(read.kind === "ok" && [read.config.seenGraceMs, read.config.groupBatches]).toEqual([
      0,
      false,
    ]);
  });
});

describe("review fixes", () => {
  it("measures a finished turn without the grace time", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify, noticeGraceMs: GRACE } });
    await w.start();
    await w.finished();
    expect(notify.mock.calls[0]?.[0].elapsedMs).toBeLessThan(GRACE);
  });

  it("still notifies when a later request is pending after the first was answered", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify, noticeGraceMs: GRACE } });
    const second = gate();
    w.driver.runTurn.mockImplementationOnce(async ({ requestApproval }) => {
      await Promise.all([
        requestApproval(commandRequest),
        (async () => {
          await sleep(30);
          await requestApproval(commandRequest);
          second.open();
        })(),
      ]);
      return done;
    });
    const id = await w.start();
    const both = await pending(w.engine, id, 2);
    const [first] = both;
    await w.engine.answer(id, { requestId: first?.id ?? "", decision: "allow", reason: null });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(notify.mock.calls[0]?.[0].event).toBe("needs_permission");
    const [left] = await pending(w.engine, id, 1);
    await w.engine.answer(id, { requestId: left?.id ?? "", decision: "allow", reason: null });
    await second.ready;
    await w.finished();
  });

  it("reports the members left waiting when the last member is cancelled", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify } });
    const batch = randomUUID();
    const a = await seedBatch(w, batch, "리뷰 A");
    const b = await seedBatch(w, batch, "리뷰 B");
    await w.run(a);
    expect(notify).not.toHaveBeenCalled();
    w.driver.runTurn.mockResolvedValueOnce({ ...done, outcome: "cancelled", text: null });
    await w.run(b);
    expect(notify.mock.calls.map(([n]) => [n.event, n.jobId])).toEqual([["done", a]]);
  });

  it("does not wait for a member whose runner died", async () => {
    const notify = notifySpy();
    const w = await world({ runner: { notify } });
    const batch = randomUUID();
    const a = await seedBatch(w, batch, "리뷰 A");
    const b = await seedBatch(w, batch, "리뷰 B");
    const job = await w.store.readJob(b);
    if (!job) throw new Error("job.json이 없습니다");
    // 실행기 없이 running으로 남은 상태. 잠금이 없다.
    await w.store.writeState(b, { ...initialState(job), turnStartedAt: new Date().toISOString() });
    await w.run(a);
    expect(notify.mock.calls.map(([n]) => n.jobId)).toEqual([a]);
  });
});
