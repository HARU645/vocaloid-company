// 리뷰 A1: 트리가 끝난 것을 확인하지 못하면 결과에 PID를 남긴다.
import { describe, expect, it, vi } from "vitest";
import { codexWorld, done, message, turnHarness } from "./m9-codex-fixtures.js";

const kill = vi.hoisted(() => ({ confirmed: false }));

// 실제로는 끄되, 확인 결과만 바꾼다.
vi.mock("../src/engine/local/cli-process.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/engine/local/cli-process.js")>();
  return {
    ...actual,
    killTree: async (child: Parameters<typeof actual.killTree>[0]) => {
      await actual.killTree(child);
      return kill.confirmed;
    },
  };
});

const notice = (pid: number | undefined) =>
  `[프로세스를 끄지 못했습니다. 작업 관리자에서 확인하세요: PID ${pid}]`;

async function run(scenario: object, confirmed: boolean, abort = false) {
  kill.confirmed = confirmed;
  const world = await codexWorld();
  await world.scenario(scenario);
  const harness = turnHarness(world.job);
  const running = world.driver.runTurn(harness.input);
  if (abort) {
    await harness.steerable;
    harness.controller.abort();
  }
  const outcome = await running;
  return { outcome, pid: world.children[0]?.pid };
}

const answered = { steps: [message("끝냈습니다"), done] };
const failed = {
  steps: [{ completed: { status: "failed", error: { message: "원문 오류 내용" } } }],
};

describe("Codex 프로세스를 끄지 못했을 때", { timeout: 20_000 }, () => {
  it("done이면 답변 끝에 PID를 적는다", async () => {
    const { outcome, pid } = await run(answered, false);
    expect(outcome.outcome).toBe("done");
    expect(outcome.text?.startsWith("끝냈습니다")).toBe(true);
    expect(outcome.text?.endsWith(notice(pid))).toBe(true);
  });

  it("failed면 오류에 원래 이유와 함께 적는다", async () => {
    const { outcome, pid } = await run(failed, false);
    expect(outcome.outcome).toBe("failed");
    expect(outcome.error).toContain("원문 오류 내용");
    expect(outcome.error).toContain(notice(pid));
  });

  it("cancelled면 오류에 적는다", async () => {
    const { outcome, pid } = await run({}, false, true);
    expect(outcome.outcome).toBe("cancelled");
    expect(outcome.error).toContain(notice(pid));
  });

  it("확인했으면 적지 않는다", async () => {
    expect((await run(answered, true)).outcome.text).toBe("끝냈습니다");
    expect((await run({}, true, true)).outcome.error ?? "").not.toContain("PID");
  });
});
