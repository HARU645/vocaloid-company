import { beforeEach, describe, expect, it, vi } from "vitest";
import { groupFindings, normalizePath, parseFindings } from "../src/review/findings.js";
import { FakeClock, FakeEngine } from "./fake-engine.js";
import { connectTools } from "./m2-fixtures.js";

describe("parseFindings", () => {
  const issue = { file: "src/a.ts", line: 7, severity: "low", content: "경계값 확인" };
  const body = JSON.stringify([issue]);

  it("§2 여는 줄과 닫는 줄이 모두 들여쓰기된 블록을 읽는다", () => {
    const text = ["- 검토 결과", "  ```findings", `  ${body}`, "  ```"].join("\n");
    expect(parseFindings(text)).toEqual({ ok: true, findings: [issue] });
  });

  it("§2 닫기 전에 여는 줄이 다시 나오면 새 블록부터 읽는다", () => {
    const text = ["```findings", "[]", "```findings", body, "```"].join("\n");
    expect(parseFindings(text)).toEqual({ ok: true, findings: [issue] });
  });

  it("§2 앞 블록이 정상이어도 마지막 여는 줄이 닫히지 않으면 실패한다", () => {
    const text = ["```findings", "[]", "```", "```findings", body].join("\n");
    expect(parseFindings(text)).toMatchObject({ ok: false, reason: expect.stringMatching(/\S/) });
  });
});

it("§3 cwd가 루트이면 절대 경로 맨 앞의 슬래시를 뗀다", () => {
  expect(normalizePath("/src/a.ts", "/")).toBe("src/a.ts");
});

it.each([7, null])(
  "§4 빈 경로로 정규화되는 지적을 각각 묶고 원문 위치를 보존한다 (line=%s)",
  (line) => {
    const cwd = "/repo/";
    const groups = groupFindings([
      {
        jobId: "w",
        cwd,
        findings: [
          { file: "./", line, severity: "low", content: "상대 경로" },
          { file: cwd, line, severity: "low", content: "작업 폴더" },
        ],
      },
    ]);
    const location = { file: null, lineFrom: null, lineTo: null };
    expect(groups).toMatchObject([
      { ...location, items: [{ file: "./", line, content: "상대 경로" }] },
      { ...location, items: [{ file: cwd, line, content: "작업 폴더" }] },
    ]);
  },
);

describe("gather", () => {
  let engine: FakeEngine;
  let call: Awaited<ReturnType<typeof connectTools>>;
  let jobId: string;

  beforeEach(async () => {
    engine = new FakeEngine();
    call = await connectTools(engine, {
      clock: new FakeClock(),
      waitPollMs: 250,
      waitMaxSeconds: 3,
    });
    jobId = (
      await engine.start({
        provider: "codex",
        prompt: "검토",
        cwd: process.cwd(),
        network: { domains: [] },
      })
    ).jobId;
  });

  it.each(["running", "needs_permission", "failed"] as const)(
    "§6 status가 done이어도 result의 %s 상태로 분류한다",
    async (state) => {
      engine.finish(jobId, "```findings\n[]\n```");
      const error = state === "failed" ? "실행 실패" : null;
      vi.spyOn(engine, "result").mockResolvedValue({
        jobId,
        state,
        text: null,
        error,
        network: { domains: [] },
        refusals: [],
      });

      expect(await call("gather", { job_ids: [jobId] })).toMatchObject({
        isError: false,
        data: {
          complete: state === "failed",
          workers: [{ job_id: jobId, state, findings: null }],
          still_running: state === "running" ? [jobId] : [],
          needs_attention: state === "needs_permission" ? [{ job_id: jobId, state }] : [],
          not_done: state === "failed" ? [{ job_id: jobId, state, error }] : [],
          groups: [],
          unparsed: [],
        },
      });
    },
  );

  const prefix = "가".repeat(3999);
  const exact = `${"가".repeat(3998)}😀`;
  it.each([
    ["4000번째가 서로게이트 쌍의 앞쪽이면 3999단위에서 자른다", `${prefix}😀`, `${prefix}…(잘림)`],
    ["정확히 4000단위이면 마지막 서로게이트 쌍까지 보존한다", exact, exact],
    ["4000번째가 서로게이트 쌍의 뒤쪽이면 쌍을 보존하고 자른다", `${exact}끝`, `${exact}…(잘림)`],
  ])("§6 unparsed.text가 UTF-16 기준으로 %s", async (_, text, expected) => {
    engine.finish(jobId, text);
    expect(await call("gather", { job_ids: [jobId] })).toMatchObject({
      isError: false,
      data: { unparsed: [{ job_id: jobId, text: expected }] },
    });
  });
});
