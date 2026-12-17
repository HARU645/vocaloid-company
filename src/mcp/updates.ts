// 지난 확인 뒤 바뀐 일을 한 번에 모은다. 지휘자가 wait로 지키지 않고 대화를 마친 뒤 다시 볼 때 쓴다.
import type { Engine, JobStatus } from "../engine/types.js";
import { type ApprovalView, approvalView } from "./approvals.js";

export const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000;
export const MAX_FINISHED = 20;

const seconds = (ms: number | null) => (ms === null ? null : Math.round(ms / 1000));

export interface UpdatesOutcome {
  checked_at: string;
  since: string;
  needs_attention: {
    job_id: string;
    title: string | null;
    role: string | null;
    provider: string;
    approvals: ApprovalView[];
  }[];
  stalled: {
    job_id: string;
    title: string | null;
    role: string | null;
    provider: string;
    elapsed_s: number | null;
    health: JobStatus["health"];
    last_activity_at: string | null;
  }[];
  finished: {
    job_id: string;
    title: string | null;
    role: string | null;
    provider: string;
    state: JobStatus["state"];
    finished_at: string | null;
    elapsed_s: number | null;
    error: string | null;
  }[];
  running_count: number;
}

export async function collectUpdates(
  engine: Engine,
  since: Date | undefined,
  now: Date = new Date(),
): Promise<UpdatesOutcome> {
  const from = since ?? new Date(now.getTime() - DEFAULT_LOOKBACK_MS);
  const jobs = await engine.recent(from);
  const outcome: UpdatesOutcome = {
    checked_at: now.toISOString(),
    since: from.toISOString(),
    needs_attention: [],
    stalled: [],
    finished: [],
    running_count: 0,
  };
  const finished: JobStatus[] = [];
  for (const job of jobs) {
    const who = { job_id: job.jobId, title: job.title, role: job.role, provider: job.provider };
    if (job.state === "needs_permission") {
      outcome.needs_attention.push({ ...who, approvals: job.approvals.map(approvalView) });
    } else if (job.state === "running") {
      if (job.health === "stalled" || job.health === "runner_lost") {
        outcome.stalled.push({
          ...who,
          elapsed_s: seconds(job.elapsedMs),
          health: job.health,
          last_activity_at: job.progress.lastActivityAt,
        });
      } else {
        outcome.running_count++;
      }
    } else if (job.updatedAt === null || Date.parse(job.updatedAt) >= from.getTime()) {
      finished.push(job);
    }
  }
  finished.sort((a, b) => Date.parse(b.updatedAt ?? "") - Date.parse(a.updatedAt ?? ""));
  outcome.finished = finished.slice(0, MAX_FINISHED).map((job) => ({
    job_id: job.jobId,
    title: job.title,
    role: job.role,
    provider: job.provider,
    state: job.state,
    finished_at: job.updatedAt,
    elapsed_s: seconds(job.elapsedMs),
    error: job.error,
  }));
  return outcome;
}
