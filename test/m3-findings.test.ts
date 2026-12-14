import { describe, expect, it } from "vitest";
import {
  DEFAULT_LINE_WINDOW,
  type Finding,
  groupFindings,
  normalizePath,
  parseFindings,
  type WorkerReport,
} from "../src/review/findings.js";

function block(body: string) {
  return ["```findings", body, "```"].join("\n");
}

function finding(
  file: string | null,
  line: number | null,
  severity: Finding["severity"] = "low",
  content = "확인 필요",
): Finding {
  return { file, line, severity, content };
}

function report(jobId: string, findings: Finding[], cwd: string | null = null): WorkerReport {
  return { jobId, findings, cwd };
}

const invalid = { ok: false, reason: expect.stringMatching(/\S/) };

describe("parseFindings", () => {
  it.each([
    ["블록 없음", "검토 완료"],
    ["다른 언어", "```json\n[]\n```"],
    ["여는 줄에 추가 단어", "```findings example\n[]\n```"],
    ["JSON 오류", block("[")],
    ["배열 아님", block("{}")],
  ])("§2 %s이면 실패한다", (_, text) => {
    expect(parseFindings(text)).toMatchObject(invalid);
  });

  it("§2 여러 블록 중 마지막 블록만 읽고 마지막 블록의 오류도 반환한다", () => {
    const first = block(JSON.stringify([finding("sample.ts", 10)]));
    expect(parseFindings(`${first}\n최종 결과\n${block("[]")}`)).toEqual({
      ok: true,
      findings: [],
    });
    expect(parseFindings(`${first}\n최종 결과\n${block("?")}`)).toMatchObject(invalid);
  });

  it("§2 CRLF와 여는 줄 뒤 공백을 허용하고 빈 배열을 보존한다", () => {
    expect(parseFindings("```findings   \r\n[]\r\n```")).toEqual({ ok: true, findings: [] });
  });

  it.each([
    ["필수 severity 누락", { content: "문제" }],
    ["필수 content 누락", { severity: "high" }],
    ["알 수 없는 severity", { severity: "critical", content: "문제" }],
    ["빈 content", { severity: "low", content: "" }],
    ["공백뿐인 content", { severity: "low", content: "  " }],
    ["숫자 content", { severity: "low", content: 7 }],
    ["숫자 file", { ...finding("a", 1), file: 5 }],
    ["0번 줄", finding("a", 0)],
    ["음수 줄", finding("a", -2)],
    ["소수 줄", finding("a", 1.5)],
    ["문자열 줄", { ...finding("a", 1), line: "1" }],
    ["null 항목", null],
  ])("§1·2 유효한 지적 뒤에 %s 항목이 오면 전체 해석에 실패한다", (_, bad) => {
    expect(parseFindings(block(JSON.stringify([finding("a", 5), bad])))).toMatchObject(invalid);
  });

  it("§1·2 file 원문을 보존하고 content 양끝 공백과 모르는 필드를 제거한다", () => {
    const file = "  .\\Src\\File.ts ";
    const raw = { file, line: 1, severity: "medium", content: "  두 단어  ", fix: "제안" };
    expect(parseFindings(block(JSON.stringify([raw])))).toEqual({
      ok: true,
      findings: [finding(file, 1, "medium", "두 단어")],
    });
  });

  it("§1·2 file이 비었거나 없으면 line도 null이고 파일만 있으면 line은 null이다", () => {
    const base = { severity: "high", content: "문제" };
    const entries = [{}, { file: "" }, { file: "   " }, { file: null }].map((fields) => ({
      ...base,
      ...fields,
      line: 8,
    }));
    expect(parseFindings(block(JSON.stringify([...entries, { ...base, file: "a" }])))).toEqual({
      ok: true,
      findings: [
        ...entries.map(() => finding(null, null, "high", "문제")),
        finding("a", null, "high", "문제"),
      ],
    });
  });
});

describe("normalizePath", () => {
  it.each([
    ["D:\\Repo\\src\\A.ts", "d:/repo", "src/a.ts"],
    ["./src//a.ts", null, "src/a.ts"],
    ["  ./././SrC///Sub//  ", null, "src/sub"],
    ["D:/rEpO/Sub/File.TS", "  D:\\Repo\\\\  ", "sub/file.ts"],
    ["././ROOT/File", "./root/", "file"],
    ["D:/repo-other/A.ts", "D:/repo/", "d:/repo-other/a.ts"],
    ["/other/x.ts", "/repo", "/other/x.ts"],
  ])("§3 %s 경로를 cwd %s 기준으로 정규화한다", (file, cwd, expected) => {
    expect(normalizePath(file, cwd)).toBe(expected);
  });
});

describe("groupFindings", () => {
  it("§4 기본 창은 3이며 기준 줄과 차이 3은 묶고 4는 분리한다", () => {
    expect(DEFAULT_LINE_WINDOW).toBe(3);
    const groups = groupFindings([
      report(
        "w",
        [44, 40, 43].map((n) => finding("a.ts", n)),
      ),
    ]);
    expect(groups.map((g) => [g.lineFrom, g.lineTo, g.items.map((i) => i.line)])).toEqual([
      [40, 43, [40, 43]],
      [44, 44, [44]],
    ]);
  });

  it("§4 40·42·44는 첫 지적 기준으로 묶으며 lineWindow로 창을 바꿀 수 있다", () => {
    const reports = [
      report(
        "w",
        [44, 42, 40].map((n) => finding("a.ts", n)),
      ),
    ];
    expect(groupFindings(reports).map((g) => g.items.map((i) => i.line))).toEqual([[40, 42], [44]]);
    expect(
      groupFindings(reports, { lineWindow: 4 }).map((g) => g.items.map((i) => i.line)),
    ).toEqual([[40, 42, 44]]);
    expect(groupFindings(reports, { lineWindow: 0 }).map((g) => g.lineFrom)).toEqual([40, 42, 44]);
  });

  it("§4 보고별 cwd로 절대·상대 경로를 묶고 items의 원문과 동률 입력 순서를 보존한다", () => {
    const later = finding("D:\\One\\src\\A.ts", 42, "high", "다음 줄");
    const first = finding("./src/a.ts", 40, "low", "먼저");
    const second = finding("src/A.ts", 40, "medium", "같은 보고");
    const third = finding("/two/src/a.ts", 40, "low", "다음 보고");
    expect(
      groupFindings([report("z", [later, first, second], "d:/one"), report("a", [third], "/two")]),
    ).toEqual([
      {
        file: "src/a.ts",
        lineFrom: 40,
        lineTo: 42,
        reporters: 2,
        severity: "high",
        items: [
          { jobId: "z", ...first },
          { jobId: "z", ...second },
          { jobId: "a", ...third },
          { jobId: "z", ...later },
        ],
      },
    ]);
  });

  it("§4 한 일꾼의 파일 단위 지적 둘은 reporters 1이고 줄 있는 묶음과 분리된다", () => {
    const first = finding("a", null, "low", "파일 전체");
    const second = finding("./A", null, "medium", "다른 문제");
    const numbered = finding("a", 5, "low");
    expect(groupFindings([report("w", [first, numbered, second])])).toEqual([
      {
        file: "a",
        lineFrom: null,
        lineTo: null,
        severity: "medium",
        reporters: 1,
        items: [
          { jobId: "w", ...first },
          { jobId: "w", ...second },
        ],
      },
      {
        file: "a",
        lineFrom: 5,
        lineTo: 5,
        severity: "low",
        reporters: 1,
        items: [{ jobId: "w", ...numbered }],
      },
    ]);
  });

  it("§4 묶음을 보고자 수, 심각도, 파일, 시작 줄, 입력 순서로 정렬한다", () => {
    const cases = [
      finding(null, null, "low", "위치 없음 Z"),
      finding("b", 1),
      finding("a", null),
      finding("a", 20),
      finding("a", 5),
      finding(null, null, "low", "위치 없음 A"),
      finding("x", 8, "medium"),
      finding("z", 9, "high"),
      finding("shared", 3),
    ];
    const groups = groupFindings([report("w1", cases), report("w2", [finding("shared", 3)])]);
    expect(groups.map((g) => [g.file, g.lineFrom, g.lineTo, g.reporters, g.severity])).toEqual([
      ["shared", 3, 3, 2, "low"],
      ["z", 9, 9, 1, "high"],
      ["x", 8, 8, 1, "medium"],
      ["a", 5, 5, 1, "low"],
      ["a", 20, 20, 1, "low"],
      ["a", null, null, 1, "low"],
      ["b", 1, 1, 1, "low"],
      [null, null, null, 1, "low"],
      [null, null, null, 1, "low"],
    ]);
    expect(groups.slice(-2).map((g) => g.items.map((i) => i.content))).toEqual([
      ["위치 없음 Z"],
      ["위치 없음 A"],
    ]);
  });
});
