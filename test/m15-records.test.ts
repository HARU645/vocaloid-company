// M15 명세(docs/m15-spec.md) 기반 테스트: 기록 파일, evaluate, 일 하나의 판정, 요약, records 도구.
// 명세만 보고 썼다.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RecordBook, recordsPath } from "../src/records/book.js";
import { formatLine } from "../src/records/summary.js";
import { temporaryDir } from "./m2-fixtures.js";
import {
  adoptedLine,
  type Data,
  findGroup,
  gradeLine,
  gradeOf,
  setup,
  snapshot,
  zero,
} from "./m15-fixtures.js";

describe("record file", () => {
  it("lives at <home>/records.jsonl and reads as empty when missing", async () => {
    const home = await temporaryDir();
    const book = new RecordBook(home);
    expect(book.path).toBe(join(home, "records.jsonl"));
    expect(recordsPath(home)).toBe(join(home, "records.jsonl"));
    expect(await book.read()).toEqual({ entries: [], skipped: 0 });
  });

  it("appends one JSON line per entry and keeps earlier lines", async () => {
    const home = await temporaryDir();
    const book = new RecordBook(home);
    const first = gradeLine("vc-1", "B", {
      at: "2026-12-18T01:00:00.000Z",
      comment: "테스트 하나 빠짐",
    });
    const second = adoptedLine("vc-1", snapshot(), "2026-12-18T02:00:00.000Z");
    await book.append(first as never);
    await book.append(second as never);
    const text = await readFile(recordsPath(home), "utf8");
    const rows = text.split("\n").filter((line) => line !== "");
    expect(rows.map((row) => JSON.parse(row))).toEqual([first, second]);
    expect(await book.read()).toEqual({ entries: [first, second], skipped: 0 });
  });

  it("skips broken or malformed lines, counts them and keeps the rest", async () => {
    const home = await temporaryDir();
    const good = gradeLine("vc-1", "A");
    const adopted = adoptedLine("vc-2");
    await writeFile(
      recordsPath(home),
      [
        "not json",
        JSON.stringify(good),
        "{}",
        JSON.stringify({ ...good, grade: "D" }),
        '{"type":"grade","job_id":"vc-3"',
        JSON.stringify(adopted),
        JSON.stringify({ type: "unknown", job_id: "vc-4" }),
        "",
      ].join("\n"),
    );
    const { entries, skipped } = await new RecordBook(home).read();
    expect(entries).toEqual([good, adopted]);
    expect(skipped).toBe(5);
  });

  it("reports skipped_lines through the records tool", async () => {
    const t = await setup();
    await t.raw("garbage", gradeLine("gone", "A"), "{");
    const data = await t.records();
    expect(data.skipped_lines).toBe(2);
    expect(data.groups).toHaveLength(1);
  });
});

describe("evaluate", () => {
  it.each([
    ["missing grade", { by: "테토", by_kind: "conductor" }],
    ["unknown grade", { grade: "D", by: "테토", by_kind: "conductor" }],
    ["lowercase grade", { grade: "a", by: "테토", by_kind: "conductor" }],
    ["empty by", { grade: "A", by: "", by_kind: "conductor" }],
    ["61 char by", { grade: "A", by: "x".repeat(61), by_kind: "conductor" }],
    ["missing by_kind", { grade: "A", by: "테토" }],
    ["unknown by_kind", { grade: "A", by: "테토", by_kind: "boss" }],
    ["501 char comment", { grade: "C", by: "테토", by_kind: "user", comment: "x".repeat(501) }],
  ])("rejects %s and writes nothing", async (_name, input) => {
    const t = await setup();
    const jobId = await t.job();
    const response = await t.call("evaluate", { job_id: jobId, ...input });
    expect(response.isError).toBe(true);
    expect(await t.lines()).toEqual([]);
  });

  it("rejects a missing job_id", async () => {
    const t = await setup();
    expect((await t.call("evaluate", { grade: "A", by: "테토", by_kind: "user" })).isError).toBe(
      true,
    );
  });

  it("accepts the limits of by and comment", async () => {
    const t = await setup();
    const jobId = await t.job();
    const response = await t.call("evaluate", {
      job_id: jobId,
      grade: "C",
      by: "x".repeat(60),
      by_kind: "worker",
      comment: "y".repeat(500),
    });
    expect(response.isError).toBe(false);
    expect(await t.lines()).toHaveLength(1);
  });

  it.each(["running", "needs_permission"] as const)(
    "rejects a %s job with invalid_input",
    async (state) => {
      const t = await setup();
      const jobId = await t.job({ state });
      const response = await t.call("evaluate", {
        job_id: jobId,
        grade: "A",
        by: "테토",
        by_kind: "conductor",
      });
      expect(response).toMatchObject({
        isError: true,
        data: { error: "invalid_input", message: expect.stringMatching(/\S/) },
      });
      expect(await t.lines()).toEqual([]);
    },
  );

  it("returns job_not_found for an unknown job", async () => {
    const t = await setup();
    const response = await t.call("evaluate", {
      job_id: "vc-missing",
      grade: "A",
      by: "테토",
      by_kind: "conductor",
    });
    expect(response).toMatchObject({ isError: true, data: { error: "job_not_found" } });
    expect(await t.lines()).toEqual([]);
  });

  it.each(["done", "failed", "cancelled"] as const)("accepts a %s job", async (state) => {
    const t = await setup();
    const jobId = await t.job({ state });
    const data = await t.evaluate(jobId, "F", "user", "전부 다시");
    expect(data.recorded).toMatchObject({ job_id: jobId, grade: "F", by_kind: "user" });
    expect(gradeOf(data.job_grade)).toBe("F");
    expect(await t.lines()).toHaveLength(1);
  });

  it("records the line it wrote with a snapshot of the job including cli_version", async () => {
    const t = await setup();
    const jobId = await t.job({
      provider: "gemini",
      model: "gemini-4-neon",
      role: "engineer",
      title: "pdf2md 표 수정",
      cliVersion: "1.5.32",
    });
    const before = Date.now();
    const data = await t.evaluate(jobId, "B", "conductor", "테스트 하나 빠짐");
    const [line] = await t.lines();
    expect(data.recorded).toEqual(line);
    expect(line).toEqual({
      type: "grade",
      job_id: jobId,
      grade: "B",
      by: "테토",
      by_kind: "conductor",
      comment: "테스트 하나 빠짐",
      at: expect.any(String),
      job: {
        provider: "gemini",
        model: "gemini-4-neon",
        cli_version: "1.5.32",
        role: "engineer",
        title: "pdf2md 표 수정",
      },
    });
    const at = Date.parse(line?.at as string);
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(new Date(at).toISOString()).toBe(line?.at);
  });

  it("stores a missing comment and missing job fields as null", async () => {
    const t = await setup();
    const jobId = await t.job({ provider: "claude" });
    const data = await t.evaluate(jobId, "A");
    expect(data.recorded).toMatchObject({
      comment: null,
      job: { provider: "claude", model: null, cli_version: null, role: null, title: null },
    });
  });

  it("returns the group of the job shaped like a records group", async () => {
    const t = await setup();
    const jobId = await t.job({ model: "m1", role: "engineer", cliVersion: "1.0" });
    await t.job({ model: "m1", role: "engineer", cliVersion: "1.0" });
    const data = await t.evaluate(jobId, "A");
    expect(data.group).toMatchObject({
      provider: "codex",
      model: "m1",
      cli_version: "1.0",
      role: "engineer",
      grades: { ...zero(), A: 1 },
      graded: 1,
      unevaluated: 1,
      adopted: 0,
      self_grades: zero(),
      line: "A 1 · B 0 · C 0 · F 0 | 평가 1건 · 미평가 1건 · 채택 0건",
      notes: [],
    });
    const { groups } = await t.records();
    expect(groups).toEqual([data.group]);
  });
});

describe("grade of one job", () => {
  it("uses the latest external grade and ignores self grades", async () => {
    const t = await setup();
    const jobId = await t.job();
    await t.evaluate(jobId, "B", "user");
    await t.evaluate(jobId, "C", "worker", "다시");
    const last = await t.evaluate(jobId, "A", "self");
    expect(gradeOf(last.job_grade)).toBe("C");
    expect(last.group).toMatchObject({
      grades: { ...zero(), C: 1 },
      graded: 1,
      unevaluated: 0,
      self_grades: { ...zero(), A: 1 },
      line: "A 0 · B 0 · C 1 · F 0 | 평가 1건 · 미평가 0건 · 채택 0건 · 자기평가 1건",
    });
    const fixed = await t.evaluate(jobId, "B", "conductor");
    expect(gradeOf(fixed.job_grade)).toBe("B");
    expect(fixed.group).toMatchObject({ grades: { ...zero(), B: 1 }, graded: 1 });
  });

  it("treats a job with only self grades as unevaluated and counts only its latest self grade", async () => {
    const t = await setup();
    const jobId = await t.job({ title: "자기평가만" });
    await t.evaluate(jobId, "C", "self");
    const data = await t.evaluate(jobId, "A", "self");
    expect(data.job_grade).toBeNull();
    expect(data.group).toMatchObject({
      grades: zero(),
      graded: 0,
      unevaluated: 1,
      self_grades: { ...zero(), A: 1 },
      line: "A 0 · B 0 · C 0 · F 0 | 평가 0건 · 미평가 1건 · 채택 0건 · 자기평가 1건",
    });
    const listed = await t.records();
    expect(listed.unevaluated.map((job) => job.job_id)).toEqual([jobId]);
    expect(listed.unevaluated_count).toBe(1);
  });
});

describe("summaries", () => {
  async function team() {
    const t = await setup();
    const e1 = await t.job({ model: "m1", cliVersion: "1.0", role: "engineer" });
    const e2 = await t.job({ model: "m1", cliVersion: "1.0", role: "engineer" });
    const e3 = await t.job({ model: "m1", cliVersion: "1.1", role: "engineer" });
    const r1 = await t.job({ model: "m1", cliVersion: "1.0", role: "reviewer" });
    const loose = await t.job({ provider: "claude", cliVersion: "2.0", state: "failed" });
    await t.evaluate(e1, "A");
    await t.evaluate(e2, "B");
    await t.evaluate(e3, "C", "user", "다시 함");
    await t.evaluate(r1, "F", "worker", "틀림");
    return { t, e1, e2, e3, r1, loose };
  }

  it("groups by worker by default", async () => {
    const { t } = await team();
    const { groups } = await t.records();
    expect(groups).toHaveLength(4);
    expect(groups[0]).toMatchObject({
      provider: "codex",
      model: "m1",
      cli_version: "1.0",
      role: "engineer",
      grades: { ...zero(), A: 1, B: 1 },
      graded: 2,
    });
    expect(findGroup(groups, { cli_version: "1.1", role: "engineer" })).toMatchObject({
      grades: { ...zero(), C: 1 },
      graded: 1,
    });
    expect(findGroup(groups, { role: "reviewer" })).toMatchObject({ graded: 1, unevaluated: 0 });
    expect(groups.at(-1)).toMatchObject({
      provider: "claude",
      model: null,
      cli_version: "2.0",
      role: null,
      graded: 0,
      unevaluated: 1,
      line: "A 0 · B 0 · C 0 · F 0 | 평가 0건 · 미평가 1건 · 채택 0건",
    });
    expect(await t.records({ group_by: "worker" })).toMatchObject({ groups });
  });

  it("groups by model across roles and versions", async () => {
    const { t } = await team();
    const { groups } = await t.records({ group_by: "model" });
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      provider: "codex",
      model: "m1",
      grades: { A: 1, B: 1, C: 1, F: 1 },
      graded: 4,
      unevaluated: 0,
    });
    expect(groups[0]).not.toHaveProperty("role");
    expect(groups[0]).not.toHaveProperty("cli_version");
    expect(groups[1]).toMatchObject({ provider: "claude", model: null, unevaluated: 1 });
  });

  it("groups by role with a null role group", async () => {
    const { t } = await team();
    const { groups } = await t.records({ group_by: "role" });
    expect(groups).toHaveLength(3);
    expect(groups[0]).toMatchObject({ role: "engineer", graded: 3 });
    expect(groups[0]).not.toHaveProperty("provider");
    expect(groups[0]).not.toHaveProperty("model");
    expect(findGroup(groups, { role: "reviewer" })).toMatchObject({ graded: 1 });
    expect(findGroup(groups, { role: null })).toMatchObject({ graded: 0, unevaluated: 1 });
  });

  it("counts done and failed but not running, waiting or cancelled jobs as unevaluated", async () => {
    const t = await setup();
    for (const state of [
      "done",
      "done",
      "failed",
      "running",
      "needs_permission",
      "cancelled",
    ] as const) {
      await t.job({ state });
    }
    const data = await t.records();
    expect(data.groups).toHaveLength(1);
    expect(data.groups[0]).toMatchObject({ unevaluated: 3, graded: 0 });
    expect(data.unevaluated_count).toBe(3);
    expect(data.unevaluated.map((job) => job.state).sort()).toEqual(["done", "done", "failed"]);
  });

  it("counts a graded cancelled job but never as unevaluated", async () => {
    const t = await setup();
    const jobId = await t.job({ state: "cancelled" });
    await t.job({ state: "cancelled" });
    const data = await t.evaluate(jobId, "C", "conductor", "중단");
    expect(data.group).toMatchObject({ graded: 1, unevaluated: 0 });
  });

  it("still groups grades and adoptions of jobs whose folder was removed", async () => {
    const t = await setup();
    const kept = await t.job({ model: "m1", cliVersion: "1.0", role: "engineer" });
    const gone = await t.job({ model: "m1", cliVersion: "1.0", role: "engineer" });
    const ungradedGone = await t.job({ model: "m1", cliVersion: "1.0", role: "engineer" });
    await t.evaluate(kept, "A");
    await t.evaluate(gone, "B");
    await t.raw(
      adoptedLine(gone, {
        provider: "codex",
        model: "m1",
        cli_version: "1.0",
        role: "engineer",
        title: null,
      } as never),
    );
    t.engine.jobs.delete(gone);
    t.engine.jobs.delete(ungradedGone);
    await t.raw(gradeLine("vc-old", "F", { comment: "옛 일", job: snapshot() }));
    const { groups, unevaluated_count } = await t.records();
    expect(unevaluated_count).toBe(0);
    expect(findGroup(groups, { provider: "codex" })).toMatchObject({
      grades: { ...zero(), A: 1, B: 1 },
      graded: 2,
      unevaluated: 0,
      adopted: 1,
    });
    expect(
      findGroup(groups, {
        provider: "gemini",
        model: "gemini-4-neon",
        cli_version: "1.5.32",
        role: "engineer",
      }),
    ).toMatchObject({ grades: { ...zero(), F: 1 }, graded: 1 });
  });

  it("groups by the snapshot taken when the grade was written", async () => {
    const t = await setup();
    const jobId = await t.job({ model: "m1", cliVersion: "1.0", role: "engineer" });
    await t.evaluate(jobId, "A");
    t.engine.setStatus(jobId, { cliVersion: "9.9" });
    const { groups } = await t.records();
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ cli_version: "1.0", graded: 1 });
  });

  it("counts adoption once per job", async () => {
    const t = await setup();
    await t.raw(adoptedLine("vc-1"), adoptedLine("vc-1"), adoptedLine("vc-1"), adoptedLine("vc-2"));
    const { groups } = await t.records();
    expect(groups).toEqual([
      expect.objectContaining({
        graded: 0,
        unevaluated: 0,
        adopted: 2,
        line: "A 0 · B 0 · C 0 · F 0 | 평가 0건 · 미평가 0건 · 채택 2건",
      }),
    ]);
  });

  it("keeps the five latest external C and F notes with comments, including superseded ones", async () => {
    const t = await setup();
    const at = (minute: number) => `2026-12-18T01:${String(minute).padStart(2, "0")}:00.000Z`;
    await t.raw(
      gradeLine("vc-1", "C", { at: at(1), comment: "첫째" }),
      gradeLine("vc-2", "F", { at: at(2), comment: "둘째" }),
      gradeLine("vc-3", "C", { at: at(3) }),
      gradeLine("vc-4", "A", { at: at(4), comment: "좋음" }),
      gradeLine("vc-5", "B", { at: at(5), comment: "조금" }),
      gradeLine("vc-6", "F", { at: at(6), comment: "자기", byKind: "self" }),
      gradeLine("vc-7", "C", { at: at(7), comment: "셋째", byKind: "user" }),
      gradeLine("vc-8", "F", { at: at(8), comment: "넷째", byKind: "worker" }),
      gradeLine("vc-9", "C", { at: at(9), comment: "다섯째" }),
      gradeLine("vc-9", "A", { at: at(10), comment: "고친 뒤" }),
      gradeLine("vc-10", "F", { at: at(11), comment: "여섯째" }),
    );
    const { groups } = await t.records();
    expect(groups).toHaveLength(1);
    const group = groups[0] as Data;
    expect(group.notes).toEqual([
      { job_id: "vc-10", grade: "F", by: "테토", comment: "여섯째", at: at(11) },
      { job_id: "vc-9", grade: "C", by: "테토", comment: "다섯째", at: at(9) },
      { job_id: "vc-8", grade: "F", by: "테토", comment: "넷째", at: at(8) },
      { job_id: "vc-7", grade: "C", by: "테토", comment: "셋째", at: at(7) },
      { job_id: "vc-2", grade: "F", by: "테토", comment: "둘째", at: at(2) },
    ]);
    expect(group).toMatchObject({
      grades: { A: 2, B: 1, C: 3, F: 3 },
      graded: 9,
      self_grades: { ...zero(), F: 1 },
      line: "A 2 · B 1 · C 3 · F 3 | 평가 9건 · 미평가 0건 · 채택 0건 · 자기평가 1건",
    });
  });

  it("hides groups with no grades, unevaluated jobs or adoptions", async () => {
    const t = await setup();
    await t.job({ state: "running" });
    await t.job({ state: "cancelled" });
    await t.job({ provider: "claude", state: "needs_permission" });
    const data = await t.records();
    expect(data).toMatchObject({ groups: [], unevaluated: [], unevaluated_count: 0 });
    expect(data.skipped_lines).toBe(0);
  });

  it("formats an empty group as 기록 없음", () => {
    expect(
      formatLine({
        grades: zero(),
        graded: 0,
        unevaluated: 0,
        adopted: 0,
        self_grades: zero(),
      } as never),
    ).toBe("기록 없음");
  });

  it("formats counts with the self-evaluation tail", () => {
    expect(
      formatLine({
        grades: { A: 8, B: 3, C: 1, F: 0 },
        graded: 12,
        unevaluated: 5,
        adopted: 9,
        self_grades: zero(),
      } as never),
    ).toBe("A 8 · B 3 · C 1 · F 0 | 평가 12건 · 미평가 5건 · 채택 9건");
    expect(
      formatLine({
        grades: { A: 8, B: 3, C: 1, F: 0 },
        graded: 12,
        unevaluated: 5,
        adopted: 9,
        self_grades: { A: 2, B: 1, C: 1, F: 0 },
      } as never),
    ).toBe("A 8 · B 3 · C 1 · F 0 | 평가 12건 · 미평가 5건 · 채택 9건 · 자기평가 4건");
  });
});

describe("records tool", () => {
  it("shows every line of one job in time order and ignores other inputs", async () => {
    const t = await setup();
    const jobId = await t.job({ role: "engineer" });
    const other = await t.job();
    await t.evaluate(jobId, "C", "conductor", "다시");
    await t.evaluate(other, "A");
    await t.raw(adoptedLine(jobId));
    await t.evaluate(jobId, "A", "self");
    await t.evaluate(jobId, "B", "user");
    const response = await t.call("records", {
      job_id: jobId,
      group_by: "role",
      provider: "claude",
      role: "nobody",
    });
    expect(response.isError).toBe(false);
    const data = response.data as Data;
    const entries = data.entries as Data[];
    expect(data.job_id).toBe(jobId);
    expect(entries.map((entry) => [entry.type, entry.grade ?? null])).toEqual([
      ["grade", "C"],
      ["adopted", null],
      ["grade", "A"],
      ["grade", "B"],
    ]);
    expect(entries.every((entry) => entry.job_id === jobId)).toBe(true);
    expect(gradeOf(data.job_grade)).toBe("B");
    expect(data).not.toHaveProperty("groups");
  });

  it("shows an empty history with a null grade for a job without lines", async () => {
    const t = await setup();
    const jobId = await t.job();
    const response = await t.call("records", { job_id: jobId });
    expect(response).toMatchObject({ isError: false, data: { job_id: jobId, entries: [] } });
    expect(response.data?.job_grade).toBeNull();
  });

  it("filters groups and unevaluated jobs by role and provider", async () => {
    const t = await setup();
    const a = await t.job({ role: "engineer", model: "m1" });
    await t.job({ role: "engineer", model: "m1" });
    const b = await t.job({ provider: "claude", role: "engineer" });
    await t.job({ provider: "claude", role: "reviewer" });
    const c = await t.job({ provider: "gemini", role: "reviewer" });
    await t.job({ provider: "codex" });
    for (const id of [a, b, c]) await t.evaluate(id, "B");

    const engineers = await t.records({ role: "engineer" });
    expect(engineers.groups.map((group) => group.role)).toEqual(["engineer", "engineer"]);
    expect(engineers.unevaluated.map((job) => job.role)).toEqual(["engineer"]);
    expect(engineers.unevaluated_count).toBe(1);

    const claude = await t.records({ provider: "claude" });
    expect(claude.groups.map((group) => group.provider)).toEqual(["claude", "claude"]);
    expect(claude.unevaluated).toEqual([expect.objectContaining({ role: "reviewer" })]);
    expect(claude.unevaluated_count).toBe(1);

    const both = await t.records({ provider: "claude", role: "reviewer" });
    expect(both.groups).toEqual([
      expect.objectContaining({ provider: "claude", role: "reviewer", unevaluated: 1 }),
    ]);
  });

  it("lists at most 20 unevaluated jobs, latest finished first, with their fields", async () => {
    const t = await setup();
    const base = Date.parse("2026-12-01T00:00:00.000Z");
    const order = [
      7, 3, 22, 0, 15, 11, 1, 18, 5, 9, 20, 2, 13, 16, 4, 21, 8, 10, 12, 6, 14, 17, 19,
    ];
    const ids = new Map<number, string>();
    for (const n of order) {
      const id = await t.job({
        title: `일 ${n}`,
        role: "engineer",
        model: "m1",
        state: n % 4 === 0 ? "failed" : "done",
        updatedAt: new Date(base + n * 60_000).toISOString(),
      });
      ids.set(n, id);
    }
    const graded = ids.get(21) as string;
    await t.evaluate(graded, "A");
    t.engine.setStatus(graded, { updatedAt: new Date(base + 21 * 60_000).toISOString() });

    const data = await t.records();
    expect(data.unevaluated_count).toBe(22);
    expect(data.unevaluated).toHaveLength(20);
    const expected = [22, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2];
    expect(data.unevaluated.map((job) => job.job_id)).toEqual(expected.map((n) => ids.get(n)));
    expect(data.unevaluated[0]).toEqual({
      job_id: ids.get(22),
      title: "일 22",
      role: "engineer",
      provider: "codex",
      model: "m1",
      state: "done",
      finished_at: new Date(base + 22 * 60_000).toISOString(),
    });
    expect(data.unevaluated[1]).toMatchObject({ state: "failed" });
  });

  it("rejects an unknown group_by", async () => {
    const t = await setup();
    expect((await t.call("records", { group_by: "title" })).isError).toBe(true);
  });
});
