import { afterEach, describe, expect, it } from "vitest";
import { killTreeWarning } from "../src/engine/local/cli-process.js";
import type { TurnOutcome } from "../src/engine/local/driver.js";
import { connectTools } from "./m2-fixtures.js";
import {
  cancelled,
  closeWorlds,
  commandRequest,
  done,
  gate,
  pending,
  type World,
  world,
} from "./m9-fixtures.js";

afterEach(closeWorlds);

const BETWEEN = "\n\n---\n\n";
const refusal = (target: string) => ({ kind: "read" as const, target });
const answer = (text: string): TurnOutcome => ({ ...done, text, refusals: [refusal(text)] });
const failed = (error: string): TurnOutcome => ({ ...done, outcome: "failed", text: null, error });

/** 첫 턴이 도는 동안 queued를 넣고, 첫 턴은 first로 끝난다. 뒤 턴은 rest 순서대로 끝난다 */
async function chain(w: World, first: TurnOutcome, ...rest: TurnOutcome[]) {
  const entered = gate();
  w.driver.runTurn.mockImplementationOnce(async () => {
    entered.open();
    await w.release.ready;
    return first;
  });
  for (const [index, outcome] of rest.entries()) {
    w.driver.runTurn.mockImplementationOnce(async (input) => {
      if (index < rest.length - 1) await w.store.addPrompt(input.job.id, `지시 ${index + 3}`);
      return outcome;
    });
  }
  const id = await w.start();
  await entered.ready;
  await w.store.addPrompt(id, "지시 2");
  w.release.open();
  await w.finished();
  expect(w.turns()).toHaveLength(rest.length + 1);
  return id;
}

describe("turns that follow without a pause", () => {
  it("keeps the earlier answer and shutdown warning when the next turn is cancelled", async () => {
    const w = await world();
    const call = await connectTools(w.engine, { companyHome: w.store.home });
    const text = "첫 답변";
    const error = killTreeWarning(1234);
    w.driver.runTurn
      .mockImplementationOnce(async ({ job }) => {
        await w.store.addPrompt(job.id, "다음 지시");
        return answer(text);
      })
      .mockImplementationOnce(async (input) => {
        await input.requestApproval(commandRequest);
        return { ...cancelled, error };
      });
    const job_id = await w.start();
    await pending(w.engine, job_id);
    const result = { job_id, state: "cancelled", text, error };
    expect((await call("cancel", { job_id })).data).toMatchObject({ state: "cancelled", error });
    expect((await call("result", { job_id })).data).toMatchObject(result);
    expect((await call("wait", { job_ids: [job_id] })).data?.finished).toMatchObject([result]);
  });

  it("keeps the earlier answer and refusals in front of the new ones", async () => {
    const w = await world();
    const id = await chain(w, answer("첫 답변"), answer("둘째 답변"));
    expect(await w.engine.result(id)).toMatchObject({
      state: "done",
      text: `첫 답변${BETWEEN}둘째 답변`,
      refusals: [refusal("첫 답변"), refusal("둘째 답변")],
    });
  });

  it("keeps every answer over three turns in order", async () => {
    const w = await world();
    const id = await chain(w, answer("하나"), answer("둘"), answer("셋"));
    expect(await w.engine.result(id)).toMatchObject({
      text: `하나${BETWEEN}둘${BETWEEN}셋`,
      refusals: [refusal("하나"), refusal("둘"), refusal("셋")],
    });
  });

  it.each(["failed outcome", "driver exception"])(
    "keeps the earlier answer when the next turn ends with a %s",
    async (kind) => {
      const w = await world();
      const entered = gate();
      w.driver.runTurn.mockImplementationOnce(async () => {
        entered.open();
        await w.release.ready;
        return answer("첫 답변");
      });
      if (kind === "failed outcome") w.driver.runTurn.mockResolvedValueOnce(failed("CLI 실패"));
      else w.driver.runTurn.mockRejectedValueOnce(new Error("CLI 실패"));
      const id = await w.start();
      await entered.ready;
      await w.store.addPrompt(id, "지시 2");
      w.release.open();
      await w.finished();
      expect(await w.engine.result(id)).toMatchObject({
        state: "failed",
        text: expect.stringContaining("첫 답변"),
        error: expect.stringContaining("CLI 실패"),
        refusals: expect.arrayContaining([refusal("첫 답변")]),
      });
    },
  );

  it("carries the conductor's denial of the earlier turn into the result", async () => {
    const w = await world();
    w.driver.runTurn
      .mockImplementationOnce(async (input) => {
        await input.requestApproval(commandRequest);
        await w.store.addPrompt(input.job.id, "지시 2");
        return answer("첫 답변");
      })
      .mockResolvedValueOnce(answer("둘째 답변"));
    const id = await w.start();
    const [item] = await pending(w.engine, id);
    await w.engine.answer(id, { requestId: item?.id ?? "", decision: "deny", reason: "안 됨" });
    await w.finished();
    expect((await w.engine.result(id)).refusals).toEqual([
      refusal("첫 답변"),
      { kind: "command", target: commandRequest.command, reason: "안 됨" },
      refusal("둘째 답변"),
    ]);
  });
});

describe("turns after the conductor could see the result", () => {
  it("starts fresh after a finished job is steered again", async () => {
    const w = await world();
    w.driver.runTurn
      .mockResolvedValueOnce(answer("첫 답변"))
      .mockResolvedValueOnce(answer("둘째 답변"));
    const id = await w.start();
    await w.finished();
    await w.engine.steer(id, "다음");
    await w.finished();
    const result = await w.engine.result(id);
    expect(result.text).toBe("둘째 답변");
    expect(result.refusals).toEqual([refusal("둘째 답변")]);
  });

  it("shows only the chained answers of this run, not of an earlier one", async () => {
    const w = await world();
    w.driver.runTurn.mockResolvedValueOnce(answer("지난 답변"));
    const id = await w.start();
    await w.finished();
    w.driver.runTurn
      .mockImplementationOnce(async (input) => {
        await w.store.addPrompt(input.job.id, "이어서 하나 더");
        return answer("셋");
      })
      .mockResolvedValueOnce(answer("넷"));
    await w.engine.steer(id, "다음");
    await w.finished();
    expect((await w.engine.result(id)).text).toBe(`셋${BETWEEN}넷`);
  });

  it.each([
    ["failed", failed("처음 실패")],
    ["cancelled", cancelled],
  ])("does not join the answer of a %s turn", async (_name, first) => {
    const w = await world();
    const id = await chain(w, { ...first, text: "버릴 글" }, answer("새 답변"));
    expect((await w.engine.result(id)).text).toBe("새 답변");
  });
});
