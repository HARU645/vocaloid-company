import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NetworkGrant } from "../src/engine/types.js";
import { FakeClock, FakeEngine } from "./fake-engine.js";
import { connectTools, temporaryDir } from "./m2-fixtures.js";

let engine: FakeEngine;
let rolesDir: string;
let call: Awaited<ReturnType<typeof connectTools>>;
const task = { cwd: process.cwd(), prompt: "문서 확인" };
const claude = { ...task, provider: "claude" };
const requested = { domains: [" Docs.Python.Org. ", "a.com", "docs.python.org"] };
const online: NetworkGrant = { domains: ["docs.python.org", "a.com"] };
const offline: NetworkGrant = { domains: [] };

beforeEach(async () => {
  rolesDir = await temporaryDir();
  engine = new FakeEngine();
  call = await connectTools(engine, { rolesDir, clock: new FakeClock() });
});

async function role(name: string, provider: string) {
  await writeFile(
    join(rolesDir, `${name}.md`),
    `---\nprovider: ${provider}\nwhen_to_use: 문서 확인\n---\n참고 문서를 정리한다.`,
  );
}

describe("assign", () => {
  it("1·2절: 개수 상한은 정규화·중복 제거 뒤에 본다 (2026-12-15 개정)", async () => {
    const { isError, data } = await call("assign", {
      ...claude,
      network: { domains: Array(21).fill("a.com") },
    });
    expect(isError).toBe(false);
    expect(data).toMatchObject({ network: { domains: ["a.com"] } });
  });

  it.each([
    { name: "생략", input: {}, expected: offline },
    { name: "빈 배열", input: { network: offline }, expected: offline },
    { name: "도메인 지정", input: { network: requested }, expected: online },
  ])(
    "1·4절: $name 시 엔진과 성공 응답에 정규화된 network를 전달한다",
    async ({ input, expected }) => {
      const { isError, data } = await call("assign", { ...claude, ...input });
      expect(isError).toBe(false);
      expect(data).toMatchObject({ job_id: expect.any(String), network: expected });
      expect(engine.jobs.get(String(data?.job_id))?.input.network).toEqual(expected);
    },
  );

  it.each([{ domains: "a.com" }, { domains: [123] }])(
    "1절: 잘못된 형식 입력 %j을 시작 전에 거절한다",
    async (network) => {
      expect((await call("assign", { ...claude, network })).isError).toBe(true);
      expect(engine.startCalls).toBe(0);
    },
  );

  it("4절: 웹 전체를 요청하면 invalid_network를 반환하고 start를 호출하지 않는다", async () => {
    expect(await call("assign", { ...claude, network: { domains: ["*"] } })).toMatchObject({
      isError: true,
      data: { error: "invalid_network", message: expect.stringContaining("*") },
    });
    expect(engine.startCalls).toBe(0);
  });

  it("3·7절: codex에 유효한 도메인을 요청해도 엔진이 invalid_input으로 거절한다", async () => {
    expect(await call("assign", { ...task, provider: "codex", network: online })).toMatchObject({
      isError: true,
      data: { error: "invalid_input" },
    });
    expect(engine.startCalls).toBe(1);
    expect(engine.jobs.size).toBe(0);
  });

  it("4절: 같은 역할을 써도 각 작업의 network가 엔진과 응답에 반영된다", async () => {
    await role("reader", "claude");
    for (const [network, expected] of [
      [requested, online],
      [offline, offline],
    ] as const) {
      const { isError, data } = await call("assign", { ...task, role: "reader", network });
      expect(isError).toBe(false);
      expect(data).toMatchObject({ role: "reader", network: expected });
      expect(engine.jobs.get(String(data?.job_id))?.input).toMatchObject({
        provider: "claude",
        network: expected,
      });
    }
  });
});

it("4절: assign_many는 잘못된 항목만 건너뛰고 성공 항목별 network를 반환한다", async () => {
  const response = await call("assign_many", {
    items: [
      { ...claude, prompt: "첫째", network: requested },
      { ...claude, prompt: "둘째", network: { domains: ["a.com/path"] } },
      { ...claude, prompt: "셋째" },
    ],
  });
  expect(engine.startCalls).toBe(2);
  expect(response).toMatchObject({ isError: false, data: { started: 2, failed: 1 } });
  const results = response.data?.results;
  expect(results).toHaveLength(3);
  expect(results).toContainEqual({
    index: 1,
    error: "invalid_network",
    message: expect.stringContaining("a.com/path"),
  });
  for (const [index, prompt, network] of [
    [0, "첫째", online],
    [2, "셋째", offline],
  ] as const) {
    const entry = [...engine.jobs].find(([, job]) => job.input.prompt === prompt);
    expect(entry?.[1].input.network).toEqual(network);
    expect(results).toContainEqual(expect.objectContaining({ index, job_id: entry?.[0], network }));
  }
});

describe("assign_same", () => {
  it("4절: 최상위 network가 잘못되면 전원에게 같은 오류를 반환하고 start를 호출하지 않는다", async () => {
    const response = await call("assign_same", {
      ...task,
      workers: [{ provider: "claude" }, { provider: "codex" }],
      network: { domains: ["*.com"] },
    });
    expect(engine.startCalls).toBe(0);
    expect(response).toMatchObject({ isError: false, data: { started: 0, failed: 2 } });
    const results = response.data?.results as { index: number; error: string; message: string }[];
    expect(results).toHaveLength(2);
    for (const index of [0, 1]) {
      expect(results).toContainEqual({
        index,
        error: "invalid_network",
        message: expect.stringContaining("*.com"),
      });
    }
    expect(results[0]?.message).toBe(results[1]?.message);
  });

  it("4절: 모든 일꾼의 엔진 입력과 성공 항목에 같은 정규화된 network를 넣는다", async () => {
    await role("reader", "claude");
    const response = await call("assign_same", {
      ...task,
      workers: [{ provider: "claude" }, { role: "reader" }],
      network: requested,
    });
    expect(response).toMatchObject({ isError: false, data: { started: 2, failed: 0 } });
    const ids = response.data?.job_ids as string[];
    expect(new Set(ids).size).toBe(2);
    expect(response.data?.results).toHaveLength(2);
    for (const [index, job_id] of ids.entries()) {
      expect(engine.jobs.get(job_id)?.input.network).toEqual(online);
      expect(response.data?.results).toContainEqual(
        expect.objectContaining({ index, job_id, network: online }),
      );
    }
  });
});

it("6.2·7절: roles는 Gemini 역할만 invalid로 옮긴다", async () => {
  await role("gemini", "antigravity");
  await role("reader", "claude");
  expect(await call("roles", {})).toMatchObject({
    isError: false,
    data: {
      roles: [{ name: "reader", provider: "claude" }],
      invalid: [{ file: "gemini.md", reason: expect.stringMatching(/\S/) }],
    },
  });
});

describe("작업별 network 출력", () => {
  async function finished(network: NetworkGrant | null) {
    const { jobId } = await engine.start({ ...claude, network: network ?? offline });
    if (network === null) engine.markLegacy(jobId);
    engine.finish(jobId, "```findings\n[]\n```");
    return { job_id: jobId, network };
  }

  it.each(["status", "result"])("5절: %s는 도메인·꺼짐·기록 없음을 구분한다", async (tool) => {
    for (const network of [online, offline, null]) {
      const expected = await finished(network);
      expect(await call(tool, { job_id: expected.job_id })).toMatchObject({
        isError: false,
        data: expected,
      });
    }
  });

  it.each([
    ["wait", "finished"],
    ["gather", "workers"],
  ])("5절: %s의 %s는 추가 조회 없이 작업마다 network와 null을 보존한다", async (tool, field) => {
    const jobs = [await finished(online), await finished(null), await finished(offline)];
    const result = vi.spyOn(engine, "result");
    const response = await call(tool, { job_ids: jobs.map((job) => job.job_id) });
    expect(response.isError).toBe(false);
    expect(response.data?.[field]).toHaveLength(jobs.length);
    for (const job of jobs) {
      expect(response.data?.[field]).toContainEqual(expect.objectContaining(job));
    }
    expect(engine.statusCalls).toBeLessThanOrEqual(jobs.length);
    expect(result.mock.calls.length).toBeLessThanOrEqual(jobs.length);
  });

  it("5절: wait는 실패하거나 중단한 작업의 network도 표시한다", async () => {
    const failed = await engine.start({ ...claude, network: offline });
    const cancelled = await engine.start({ ...claude, network: online });
    engine.fail(failed.jobId, "작업 실패");
    await engine.cancel(cancelled.jobId);
    const response = await call("wait", { job_ids: [failed.jobId, cancelled.jobId] });
    expect(response.isError).toBe(false);
    expect(response.data?.finished).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ job_id: failed.jobId, network: offline }),
        expect.objectContaining({ job_id: cancelled.jobId, network: online }),
      ]),
    );
  });

  it("5절: gather는 아직 실행 중인 일꾼의 network도 표시한다", async () => {
    const { jobId } = await engine.start({ ...claude, network: online });
    const done = await finished(null);
    const response = await call("gather", { job_ids: [jobId, done.job_id], timeout_seconds: 1 });
    expect(response.isError).toBe(false);
    expect(response.data?.workers).toContainEqual(
      expect.objectContaining({ job_id: jobId, network: online }),
    );
  });
});
