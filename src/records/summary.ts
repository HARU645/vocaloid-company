// 기록부 요약. 저장하지 않고 부를 때마다 기록 줄과 남은 작업 목록에서 계산한다.
import type { JobStatus } from "../engine/types.js";
import { GRADES, type Grade, type GradeEntry, type JobSnapshot, type RecordEntry } from "./book.js";

export type GroupBy = "worker" | "model" | "role";

export interface GroupKey {
  provider?: string;
  model?: string | null;
  cli_version?: string | null;
  role?: string | null;
}

export type GradeCounts = Record<Grade, number>;

export interface GroupSummary extends GroupKey {
  grades: GradeCounts;
  graded: number;
  unevaluated: number;
  adopted: number;
  self_grades: GradeCounts;
  line: string;
  notes: { job_id: string; grade: Grade; by: string; comment: string; at: string }[];
}

export interface UnevaluatedJob {
  job_id: string;
  title: string | null;
  role: string | null;
  provider: string;
  model: string | null;
  state: JobStatus["state"];
  finished_at: string | null;
}

export interface SummaryFilter {
  groupBy: GroupBy;
  role?: string;
  provider?: string;
}

const MAX_NOTES = 5;

export function jobSnapshot(status: JobStatus): JobSnapshot {
  return {
    provider: status.provider,
    model: status.model,
    cli_version: status.cliVersion,
    role: status.role,
    title: status.title,
  };
}

/** 일마다 가장 나중 판정. 기록 줄은 쓴 순서대로 있다. */
function latestGrades(entries: readonly RecordEntry[], self: boolean): Map<string, GradeEntry> {
  const latest = new Map<string, GradeEntry>();
  for (const entry of entries) {
    if (entry.type === "grade" && (entry.by_kind === "self") === self) {
      latest.set(entry.job_id, entry);
    }
  }
  return latest;
}

/** 이 일의 지금 외부 판정. 자기평가는 넣지 않는다. */
export function currentGrade(entries: readonly RecordEntry[], jobId: string): GradeEntry | null {
  return latestGrades(entries, false).get(jobId) ?? null;
}

function isFinished(job: JobStatus): boolean {
  return job.state === "done" || job.state === "failed";
}

/** 외부 판정이 없는 끝난 일. 최근 끝난 것부터. */
export function unevaluatedJobs(
  entries: readonly RecordEntry[],
  jobs: readonly JobStatus[],
): UnevaluatedJob[] {
  const graded = latestGrades(entries, false);
  return jobs
    .filter((job) => isFinished(job) && !graded.has(job.jobId))
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
    .map((job) => ({
      job_id: job.jobId,
      title: job.title,
      role: job.role,
      provider: job.provider,
      model: job.model,
      state: job.state,
      finished_at: job.updatedAt,
    }));
}

function keyOf(job: JobSnapshot, groupBy: GroupBy): GroupKey {
  switch (groupBy) {
    case "worker":
      return {
        provider: job.provider,
        model: job.model,
        cli_version: job.cli_version,
        role: job.role,
      };
    case "model":
      return { provider: job.provider, model: job.model };
    case "role":
      return { role: job.role };
  }
}

const emptyCounts = (): GradeCounts => ({ A: 0, B: 0, C: 0, F: 0 });

interface Tally {
  key: GroupKey;
  grades: GradeCounts;
  self: GradeCounts;
  unevaluated: number;
  adopted: Set<string>;
  notes: GradeEntry[];
}

export function summarize(
  entries: readonly RecordEntry[],
  jobs: readonly JobStatus[],
  filter: SummaryFilter,
): GroupSummary[] {
  const accepts = (job: JobSnapshot) =>
    (filter.role === undefined || job.role === filter.role) &&
    (filter.provider === undefined || job.provider === filter.provider);
  const tallies = new Map<string, Tally>();
  const tally = (job: JobSnapshot): Tally | null => {
    if (!accepts(job)) return null;
    const key = keyOf(job, filter.groupBy);
    const id = JSON.stringify(key);
    let found = tallies.get(id);
    if (!found) {
      found = {
        key,
        grades: emptyCounts(),
        self: emptyCounts(),
        unevaluated: 0,
        adopted: new Set(),
        notes: [],
      };
      tallies.set(id, found);
    }
    return found;
  };

  const graded = latestGrades(entries, false);
  for (const entry of graded.values()) {
    const t = tally(entry.job);
    if (t) t.grades[entry.grade]++;
  }
  for (const entry of latestGrades(entries, true).values()) {
    const t = tally(entry.job);
    if (t) t.self[entry.grade]++;
  }
  for (const entry of entries) {
    if (entry.type === "adopted") {
      tally(entry.job)?.adopted.add(entry.job_id);
    } else if (
      entry.by_kind !== "self" &&
      (entry.grade === "C" || entry.grade === "F") &&
      entry.comment
    ) {
      tally(entry.job)?.notes.push(entry);
    }
  }
  for (const job of jobs) {
    if (!isFinished(job) || graded.has(job.jobId)) continue;
    const t = tally(jobSnapshot(job));
    if (t) t.unevaluated++;
  }

  return [...tallies.values()]
    .map(toSummary)
    .filter((g) => g.graded + g.unevaluated + g.adopted + total(g.self_grades) > 0)
    .sort((a, b) => b.graded - a.graded || sortKey(a).localeCompare(sortKey(b)));
}

function toSummary(t: Tally): GroupSummary {
  const group = {
    ...t.key,
    grades: t.grades,
    graded: total(t.grades),
    unevaluated: t.unevaluated,
    adopted: t.adopted.size,
    self_grades: t.self,
    notes: t.notes
      .slice(-MAX_NOTES)
      .reverse()
      .map((n) => ({
        job_id: n.job_id,
        grade: n.grade,
        by: n.by,
        comment: n.comment ?? "",
        at: n.at,
      })),
  };
  return { ...group, line: formatLine(group) };
}

function sortKey(group: GroupSummary): string {
  return JSON.stringify([group.provider, group.model, group.cli_version, group.role]);
}

function total(counts: GradeCounts): number {
  return GRADES.reduce((sum, grade) => sum + counts[grade], 0);
}

/** 예: "A 8 · B 3 · C 1 · F 0 | 평가 12건 · 미평가 5건 · 채택 9건" */
export function formatLine(
  group: Pick<GroupSummary, "grades" | "unevaluated" | "adopted" | "self_grades">,
): string {
  const graded = total(group.grades);
  const selfCount = total(group.self_grades);
  if (graded + group.unevaluated + group.adopted + selfCount === 0) return "기록 없음";
  const grades = GRADES.map((grade) => `${grade} ${group.grades[grade]}`).join(" · ");
  const tail = selfCount > 0 ? ` · 자기평가 ${selfCount}건` : "";
  return `${grades} | 평가 ${graded}건 · 미평가 ${group.unevaluated}건 · 채택 ${group.adopted}건${tail}`;
}

/** same을 만족하는 기록과 작업만 한 묶음으로 센다. 없으면 null. */
function onlyGroup(
  entries: readonly RecordEntry[],
  jobs: readonly JobStatus[],
  same: (job: JobSnapshot) => boolean,
  groupBy: GroupBy,
): GroupSummary | null {
  const groups = summarize(
    entries.filter((entry) => same(entry.job)),
    jobs.filter((job) => same(jobSnapshot(job))),
    { groupBy },
  );
  return groups[0] ?? null;
}

/** 이 작업과 공급자, 모델, CLI 버전, 역할이 모두 같은 묶음. */
export function groupFor(
  entries: readonly RecordEntry[],
  jobs: readonly JobStatus[],
  job: JobSnapshot,
): GroupSummary | null {
  const key = JSON.stringify(keyOf(job, "worker"));
  return onlyGroup(
    entries,
    jobs,
    (other) => JSON.stringify(keyOf(other, "worker")) === key,
    "worker",
  );
}

/** 역할 이름, 공급자, 모델이 모두 같은 일만 센다. CLI 버전은 합친다. */
export function roleRecord(
  entries: readonly RecordEntry[],
  jobs: readonly JobStatus[],
  role: { name: string; provider: string; model: string | null },
): string {
  const same = (job: JobSnapshot) =>
    job.role === role.name && job.provider === role.provider && job.model === role.model;
  return onlyGroup(entries, jobs, same, "role")?.line ?? "기록 없음";
}
