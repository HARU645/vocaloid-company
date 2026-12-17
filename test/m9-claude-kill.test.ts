// 리뷰 A1과 C13: 트리를 끄지 못해도 정해진 시간 안에 돌아오고, 결과에 PID를 남긴다.
import { describe, expect, it, vi } from "vitest";
import { claudeWorld, init, result, type Script, turnHarness } from "./m9-claude-fixtures.js";

// 끄지 못한 상황: 프로세스는 남고 false가 돌아온다. 남은 프로세스는 fixtures가 치운다.
vi.mock("../src/engine/local/cli-process.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/engine/local/cli-process.js")>()),
  killTree: async () => false,
}));

async function world(script: Script) {
  const w = await claudeWorld();
  w.flags.push("stubborn");
  const fake = w.driver(script);
  const harness = turnHarness(w.job);
  const outcome = fake.driver.runTurn(harness.input);
  const notice = async () =>
    `[프로세스를 끄지 못했습니다. 작업 관리자에서 확인하세요: PID ${(await w.pids())[0]}]`;
  return { ...harness, outcome, notice, pids: w.pids };
}

const forever = () => new Promise<never>(() => {});

describe("Claude 프로세스를 끄지 못했을 때", { timeout: 40_000 }, () => {
  it("SDK 반복이 끝나지 않아도 done으로 돌아오고 답변 끝에 PID를 적는다", async () => {
    const { outcome, notice } = await world(async function* (run) {
      run.spawn();
      yield init(run.sessionId);
      await run.next();
      yield result("끝냈습니다");
      await forever();
    });
    const done = await outcome;
    expect(done.outcome).toBe("done");
    expect(done.text?.startsWith("끝냈습니다")).toBe(true);
    expect(done.text?.endsWith(await notice())).toBe(true);
  });

  it("중단도 돌아오고 오류에 PID를 적는다", async () => {
    let ready!: () => void;
    const running = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const { outcome, notice, controller, pids } = await world(async function* (run) {
      run.spawn();
      yield init(run.sessionId);
      await run.next();
      await vi.waitFor(async () => expect(await pids()).toHaveLength(1), { timeout: 10_000 });
      ready();
      await forever();
    });
    await running;
    controller.abort();
    const done = await outcome;
    expect(done.outcome).toBe("cancelled");
    expect(done.error).toContain(await notice());
  });
});
