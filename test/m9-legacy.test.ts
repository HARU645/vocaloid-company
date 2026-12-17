import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireLock } from "../src/engine/local/lock.js";
import { initialState } from "../src/engine/local/runner.js";
import { closeWorlds, done, type World, world } from "./m9-fixtures.js";

afterEach(closeWorlds);

/** M9 전의 서버와 실행기가 남긴 state.json. approvals, uncertain, edited가 없다 */
async function oldJob(w: World, state: "done" | "running", updatedAt = new Date().toISOString()) {
  const { id, first } = await w.seed("예전 지시");
  await w.store.archive(id, [first]);
  const body = {
    state,
    conversationId: "old-conversation",
    text: state === "done" ? "예전 답변" : null,
    error: null,
    progress: { lastTool: "view_file", toolCalls: 4, lastActivityAt: null },
    refusals: [{ kind: "read", target: "secret.txt" }],
    grants: { folders: [], domains: [] },
    taken: [first],
    droppedInstructions: 0,
    updatedAt,
  };
  await writeFile(join(w.store.dir(id), "state.json"), JSON.stringify(body));
  return id;
}

describe("records written before M9", () => {
  it("reads a finished job with no approvals field", async () => {
    const w = await world();
    const id = await oldJob(w, "done");
    expect(await w.engine.status(id)).toMatchObject({
      state: "done",
      approvals: [],
      refusals: [{ kind: "read", target: "secret.txt" }],
    });
    expect(await w.engine.result(id)).toMatchObject({ state: "done", text: "예전 답변" });
  });

  it("continues the old conversation", async () => {
    const w = await world();
    const id = await oldJob(w, "done");
    await w.engine.steer(id, "이어서");
    await w.finished();
    expect(w.turns()).toHaveLength(1);
    expect(w.turns()[0]).toMatchObject({ prompt: "이어서", conversationId: "old-conversation" });
    expect(await w.engine.result(id)).toMatchObject({ state: "done", text: done.text });
  });

  it("shows a running old job as running, not waiting for permission", async () => {
    const w = await world();
    const id = await oldJob(w, "running");
    const lock = await acquireLock(id);
    try {
      expect(await w.engine.status(id)).toMatchObject({ state: "running", approvals: [] });
    } finally {
      await lock?.release();
    }
  });

  it("cleans up an expired job whose inbox holds only an answer", async () => {
    const w = await world();
    const month = new Date(Date.now() - 31 * 86_400_000).toISOString();
    const stray = await oldJob(w, "done", month);
    await w.store.addAnswer(stray, { requestId: "req-1a2b3c4d", decision: "allow", reason: null });
    const waiting = await w.seed();
    await w.store.writeState(waiting.id, {
      ...initialState(waiting.job),
      state: "done",
      updatedAt: month,
    });
    const fresh = await w.start();
    await w.finished();
    // 아직 처리하지 않은 지시가 있는 작업은 남는다.
    await vi.waitFor(
      async () => expect((await w.store.listJobIds()).sort()).toEqual([waiting.id, fresh].sort()),
      { timeout: 4000 },
    );
  });
});

describe("Paseo job IDs", () => {
  const legacy = (id: string) =>
    `작업 "${id}"는 Paseo로 맡긴 옛 작업이라 볼 수 없습니다. 같은 일을 새로 맡기세요.`;

  it.each(["3f2a9c1e-7b4d-4f3a-9c2e-1a2b3c4d5e6f", "agent-12", "job-1"])(
    "tells that %s is an old job on every operation",
    async (id) => {
      const w = await world();
      const spawn = vi.fn();
      const engine = w.server(spawn);
      for (const operation of [
        () => engine.status(id),
        () => engine.result(id),
        () => engine.steer(id, "추가"),
        () => engine.cancel(id),
        () => engine.grant(id, { folders: [], domains: ["example.org"] }, "열기"),
        () => engine.answer(id, { requestId: "req-1a2b3c4d", decision: "allow", reason: null }),
      ]) {
        await expect(operation()).rejects.toMatchObject({
          code: "job_not_found",
          message: legacy(id),
        });
      }
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it("does not call an unknown vc- ID an old Paseo job", async () => {
    const w = await world();
    await expect(w.engine.status("vc-00000000-0000-4000-8000-000000000000")).rejects.toMatchObject({
      code: "job_not_found",
      message: expect.not.stringContaining("Paseo"),
    });
  });
});
