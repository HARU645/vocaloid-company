import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FINDINGS_INSTRUCTION } from "../src/review/findings.js";
import { FakeClock, FakeEngine } from "./fake-engine.js";
import { connectTools, temporaryDir } from "./m2-fixtures.js";

let engine: FakeEngine;
let clock: FakeClock;
let call: Awaited<ReturnType<typeof connectTools>>;
let rolesDir: string;
const task = { prompt: "변경 사항을 검토\n경계값도 확인", cwd: process.cwd(), title: "공동 검토" };

beforeEach(async () => {
  rolesDir = await temporaryDir();
  engine = new FakeEngine();
  clock = new FakeClock();
  call = await connectTools(engine, { rolesDir, clock, waitPollMs: 250, waitMaxSeconds: 3 });
});

async function reviewerRole() {
  await writeFile(
    join(rolesDir, "reviewer.md"),
    [
      "---",
      "provider: claude",
      "when_to_use: 리뷰",
      "model: role-model",
      "thinking: high",
      "mode: plan",
      "---",
      "변경점을 찾아라.",
    ].join("\n"),
  );
}

describe("assign_same", () => {
  it.each([1, 6])("§5 일꾼 %i명은 호출을 거절한다", async (count) => {
    expect(
      (await call("assign_same", { ...task, workers: Array(count).fill({ provider: "codex" }) }))
        .isError,
    ).toBe(true);
    expect(engine.jobs.size).toBe(0);
  });

  it.each([2, 5])("§1·5 일꾼 %i명 모두에게 같은 prompt, cwd, title을 전달한다", async (count) => {
    const workers = Array.from({ length: count }, (_, i) => ({
      provider: "codex",
      model: `model-${i}`,
    }));
    const result = await call("assign_same", { ...task, workers });
    expect(result).toMatchObject({ isError: false, data: { started: count, failed: 0 } });
    expect(engine.jobs.size).toBe(count);
    const ids = workers.map((worker) => {
      const entry = [...engine.jobs].find(([, job]) => job.input.model === worker.model);
      expect(entry?.[1].input).toMatchObject({
        ...task,
        ...worker,
        prompt: `${task.prompt}\n\n${FINDINGS_INSTRUCTION}`,
      });
      return entry?.[0];
    });
    expect(result.data?.job_ids).toEqual(ids);
  });

  it("§5 role 또는 provider 중 정확히 하나를 지정해야 하며 오류는 해당 일꾼에만 반영한다", async () => {
    await reviewerRole();
    const result = await call("assign_same", {
      ...task,
      workers: [{}, { role: "reviewer", provider: "claude" }, { provider: "codex" }],
    });
    expect(engine.jobs.size).toBe(1);
    const [id] = engine.jobs.keys();
    const error = { error: "invalid_input", message: expect.stringMatching(/\S/) };
    expect(result).toMatchObject({
      isError: false,
      data: { started: 1, failed: 2, job_ids: [id] },
    });
    expect(result.data?.results).toHaveLength(3);
    expect(result.data?.results).toEqual(
      expect.arrayContaining([
        { index: 0, ...error },
        { index: 1, ...error },
        { index: 2, job_id: id, network: { domains: [] } },
      ]),
    );
  });

  it("§5 역할의 기본값과 개별 재정의 값을 각각 적용한다", async () => {
    await reviewerRole();
    const overrides = { model: "override-model", thinking: "low", mode: "default" };
    const result = await call("assign_same", {
      ...task,
      workers: [{ role: "reviewer" }, { role: "reviewer", ...overrides }],
    });
    expect(result).toMatchObject({ isError: false, data: { started: 2, failed: 0 } });
    const ids = result.data?.job_ids as string[];
    expect(ids).toHaveLength(2);
    for (const [index, id] of ids.entries()) {
      expect(result.data?.results).toContainEqual({
        index,
        job_id: id,
        role: "reviewer",
        network: { domains: [] },
      });
      expect(engine.jobs.get(id)?.input).toMatchObject({
        ...task,
        prompt: `${task.prompt}\n\n${FINDINGS_INSTRUCTION}`,
        provider: "claude",
        systemPrompt: "변경점을 찾아라.",
        ...(index === 0 ? { model: "role-model", thinking: "high", mode: "plan" } : overrides),
      });
    }
  });

  it("§5 동시에 시작하고 중간 실패와 역순 완료에도 job_ids는 입력 순서다", async () => {
    const start = engine.start.bind(engine);
    let releaseFirst = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    vi.spyOn(engine, "start").mockImplementation(async (input) => {
      if (input.provider === "codex") await gate;
      return start(input);
    });
    const pending = call("assign_same", {
      ...task,
      workers: [{ provider: "codex" }, { role: "absent" }, { provider: "claude" }],
    });
    try {
      await vi.waitFor(() =>
        expect([...engine.jobs.values()].map((job) => job.input.provider)).toEqual(["claude"]),
      );
    } finally {
      releaseFirst();
    }
    const result = await pending;
    const [last, first] = engine.jobs.keys();
    expect(engine.jobs.size).toBe(2);
    expect(result).toMatchObject({
      isError: false,
      data: { started: 2, failed: 1, job_ids: [first, last] },
    });
    expect(result.data?.results).toHaveLength(3);
    expect(result.data?.results).toEqual(
      expect.arrayContaining([
        { index: 0, job_id: first, network: { domains: [] } },
        { index: 1, error: "role_not_found", message: expect.stringMatching(/\S/) },
        { index: 2, job_id: last, network: { domains: [] } },
      ]),
    );
  });
});

function answer(findings: unknown[]) {
  return ["```findings", JSON.stringify(findings), "```"].join("\n");
}

async function start(provider = "codex", cwd = task.cwd) {
  return (
    await engine.start({
      provider,
      cwd,
      prompt: task.prompt,
      model: `${provider}-model`,
      network: { domains: [] },
    })
  ).jobId;
}

const issue = { file: "src/a.ts", line: 3, severity: "low", content: "문제" };
const empty = answer([]);

describe("gather", () => {
  it.each([0, 11])("§6 작업 ID %i개는 거절한다", async (count) => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = await start();
      engine.finish(id, empty);
      ids.push(id);
    }
    expect((await call("gather", { job_ids: ids })).isError).toBe(true);
  });

  it("§6 작업 ID 10개를 받는다", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const id = await start();
      engine.finish(id, empty);
      ids.push(id);
    }
    expect(await call("gather", { job_ids: ids })).toMatchObject({
      isError: false,
      data: { complete: true, workers: ids.map((job_id) => ({ job_id, findings: 0 })) },
    });
  });

  it("§6 먼저 끝난 일이 있어도 마지막 일이 끝날 때까지 기다리고 workers는 입력 순서다", async () => {
    const first = await start();
    const last = await start("claude");
    clock.at(250, () => engine.finish(first, empty));
    clock.at(750, () => engine.finish(last, answer([issue])));
    expect(await call("gather", { job_ids: [last, first], timeout_seconds: 2 })).toMatchObject({
      isError: false,
      data: {
        complete: true,
        still_running: [],
        needs_attention: [],
        timeout_seconds: 2,
        workers: [
          { job_id: last, provider: "claude", model: "claude-model", state: "done", findings: 1 },
          { job_id: first, provider: "codex", model: "codex-model", state: "done", findings: 0 },
        ],
        groups: [
          {
            file: issue.file,
            line_from: 3,
            line_to: 3,
            reporters: 1,
            of: 2,
            severity: "low",
            items: [{ job_id: last, provider: "claude", ...issue }],
          },
        ],
      },
    });
    expect(clock.now()).toBe(750);
  });

  it("§6 실행 중인 일이 끝나고 승인 대기만 남으면 즉시 반환한다", async () => {
    const waiting = await start();
    const active = await start();
    engine.setState(waiting, "needs_permission");
    clock.at(500, () => engine.finish(active, empty));
    expect(await call("gather", { job_ids: [waiting, active] })).toMatchObject({
      isError: false,
      data: {
        complete: false,
        still_running: [],
        needs_attention: [{ job_id: waiting, state: "needs_permission" }],
        workers: [
          { job_id: waiting, state: "needs_permission", findings: null },
          { job_id: active, state: "done", findings: 0 },
        ],
      },
    });
    expect(clock.now()).toBe(500);
  });

  it.each([
    [1, 1],
    [9, 3],
  ])(
    "§6 요청 %i초는 %i초까지 기다려 부분 결과를 주고 재호출하면 다시 수집한다",
    async (requested, used) => {
      const done = await start();
      const active = await start();
      clock.at(250, () => engine.finish(done, answer([issue])));
      const args = { job_ids: [done, active], timeout_seconds: requested };
      expect(await call("gather", args)).toMatchObject({
        isError: false,
        data: {
          complete: false,
          timeout_seconds: used,
          still_running: [active],
          needs_attention: [],
          workers: [
            { job_id: done, findings: 1 },
            { job_id: active, state: "running", findings: null },
          ],
          groups: [{ reporters: 1, of: 1, items: [{ job_id: done, ...issue }] }],
        },
      });
      expect(clock.now()).toBe(used * 1000);
      engine.finish(active, answer([issue]));
      expect(await call("gather", args)).toMatchObject({
        isError: false,
        data: { complete: true, still_running: [], groups: [{ reporters: 2, of: 2 }] },
      });
    },
  );

  it.each([4000, 4001])(
    "§6 형식 밖 답변 %i자의 앞 4000자를 보존하고 초과분만 잘림 표시한다",
    async (size) => {
      const bad = await start();
      const good = await start();
      const prefix = `${"가".repeat(3999)}끝`;
      const text = size === 4000 ? prefix : `${prefix}밖`;
      engine.finish(bad, text);
      engine.finish(good, answer([issue]));
      expect(await call("gather", { job_ids: [bad, good] })).toMatchObject({
        isError: false,
        data: {
          complete: true,
          unparsed: [
            {
              job_id: bad,
              reason: expect.stringMatching(/\S/),
              text: size === 4000 ? prefix : `${prefix}…(잘림)`,
            },
          ],
          workers: [
            { job_id: bad, state: "done", findings: null },
            { job_id: good, findings: 1 },
          ],
          groups: [{ reporters: 1, of: 1 }],
          not_done: [],
        },
      });
    },
  );

  it("§6 실패·취소는 not_done에 담고 해석·대기를 끝낸다", async () => {
    const failed = await start();
    const cancelled = await start();
    engine.fail(failed, "실행 실패");
    await engine.cancel(cancelled);
    const result = await call("gather", { job_ids: [failed, cancelled] });
    expect(result).toMatchObject({
      isError: false,
      data: {
        complete: true,
        still_running: [],
        needs_attention: [],
        groups: [],
        unparsed: [],
        workers: [
          { job_id: failed, state: "failed", findings: null },
          { job_id: cancelled, state: "cancelled", findings: null },
        ],
      },
    });
    expect(result.data?.not_done).toHaveLength(2);
    expect(result.data?.not_done).toEqual(
      expect.arrayContaining([
        { job_id: failed, state: "failed", error: "실행 실패" },
        { job_id: cancelled, state: "cancelled", error: null },
      ]),
    );
    expect(clock.now()).toBe(0);
  });

  it("§6 중복 ID는 한 번만 집계하고 모르는 ID는 unknown에만 담는다", async () => {
    const known = await start();
    clock.at(250, () => engine.finish(known, answer([issue])));
    expect(await call("gather", { job_ids: ["missing", known, known, "missing"] })).toMatchObject({
      isError: false,
      data: {
        complete: true,
        unknown: [
          { job_id: "missing", error: "job_not_found", message: expect.stringMatching(/\S/) },
        ],
        workers: [{ job_id: known, findings: 1 }],
        groups: [{ of: 1, reporters: 1, items: [{ job_id: known, ...issue }] }],
      },
    });
  });

  it("§6 모든 ID를 모르면 job_not_found로 호출이 실패한다", async () => {
    expect(await call("gather", { job_ids: ["missing", "absent"] })).toMatchObject({
      isError: true,
      data: { error: "job_not_found" },
    });
  });

  it("§6 status와 result 사이에 사라진 작업만 unknown에 담는다", async () => {
    const kept = await start();
    const lost = await start();
    engine.finish(kept, answer([issue]));
    engine.finish(lost, empty);
    const original = engine.result.bind(engine);
    vi.spyOn(engine, "result").mockImplementation(async (id) => {
      if (id === lost) engine.jobs.delete(id);
      return original(id);
    });
    expect(await call("gather", { job_ids: [lost, kept] })).toMatchObject({
      isError: false,
      data: {
        complete: true,
        unknown: [{ job_id: lost, error: "job_not_found", message: expect.stringMatching(/\S/) }],
        workers: [{ job_id: kept, findings: 1 }],
        groups: [{ of: 1, reporters: 1, items: [{ job_id: kept, ...issue }] }],
        unparsed: [],
        not_done: [],
      },
    });
  });

  it.each(["status", "result"] as const)(
    "§6 %s를 읽을 때 엔진이 꺼지면 호출 전체가 실패한다",
    async (phase) => {
      const id = await start();
      if (phase === "result") {
        engine.finish(id, empty);
        const original = engine.result.bind(engine);
        vi.spyOn(engine, "result").mockImplementation((id) => {
          engine.available = false;
          return original(id);
        });
      } else {
        clock.at(250, () => {
          engine.available = false;
        });
      }
      expect(await call("gather", { job_ids: ["absent", id] })).toMatchObject({
        isError: true,
        data: { error: "engine_unavailable" },
      });
    },
  );

  it("§4·6 status별 cwd로 경로를 합치고 원문 위치와 공급자를 올바른 항목에 연결한다", async () => {
    const win = await start("codex", "d:/one");
    const unix = await start("claude", "/two");
    const noIssues = await start("antigravity");
    const winIssue = { ...issue, file: "D:\\One\\src\\A.ts", line: 42 };
    const unixIssue = { ...issue, file: "/two/SRC/a.ts", line: 40, severity: "high" };
    const solo = { ...issue, file: "a.ts" };
    engine.finish(win, answer([solo, winIssue]));
    engine.finish(unix, answer([unixIssue]));
    engine.finish(noIssues, empty);
    expect(await call("gather", { job_ids: [win, unix, noIssues] })).toMatchObject({
      isError: false,
      data: {
        complete: true,
        groups: [
          {
            file: "src/a.ts",
            line_from: 40,
            line_to: 42,
            reporters: 2,
            of: 3,
            severity: "high",
            items: [
              { job_id: unix, provider: "claude", ...unixIssue },
              { job_id: win, provider: "codex", ...winIssue },
            ],
          },
          {
            file: "a.ts",
            line_from: 3,
            line_to: 3,
            reporters: 1,
            of: 3,
            severity: "low",
            items: [{ job_id: win, provider: "codex", ...solo }],
          },
        ],
        workers: [
          { job_id: win, findings: 2 },
          { job_id: unix, findings: 1 },
          { job_id: noIssues, findings: 0 },
        ],
      },
    });
  });
});
