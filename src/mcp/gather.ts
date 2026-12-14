// "전부 끝날 때까지" 기다린 뒤 일꾼들의 지적을 묶어 돌려준다. wait와 같은 시계로 엔진의 status를 주기적으로 읽는다.
import { type Engine, EngineError, type JobState, type JobStatus } from "../engine/types.js";
import {
  type Finding,
  groupFindings,
  parseFindings,
  type Severity,
  type WorkerReport,
} from "../review/findings.js";
import { errorPayload } from "./tool-result.js";
import type { WaitOptions } from "./wait.js";

export const UNPARSED_TEXT_LIMIT = 4000;
const TRUNCATED_MARK = "…(잘림)";

export interface GatherOutcome {
  complete: boolean;
  workers: {
    job_id: string;
    provider: string;
    model: string | null;
    state: JobState;
    findings: number | null;
  }[];
  groups: {
    file: string | null;
    line_from: number | null;
    line_to: number | null;
    reporters: number;
    of: number;
    severity: Severity;
    items: {
      job_id: string;
      provider: string;
      file: string | null;
      line: number | null;
      severity: Severity;
      content: string;
    }[];
  }[];
  unparsed: { job_id: string; reason: string; text: string }[];
  not_done: { job_id: string; state: "failed" | "cancelled"; error: string | null }[];
  needs_attention: { job_id: string; state: "needs_permission" }[];
  still_running: string[];
  unknown: { job_id: string; error: string; message: string }[];
}

type Unknown = GatherOutcome["unknown"][number];

type Collected =
  | { kind: "parsed"; findings: Finding[] }
  | { kind: "unparsed"; reason: string; text: string }
  | { kind: "not_done"; error: string | null }
  | { kind: "gone"; unknown: Unknown }
  | { kind: "open" };

function isNotFound(error: unknown): error is EngineError {
  return error instanceof EngineError && error.code === "job_not_found";
}

function clip(text: string): string {
  return text.length > UNPARSED_TEXT_LIMIT
    ? `${text.slice(0, UNPARSED_TEXT_LIMIT)}${TRUNCATED_MARK}`
    : text;
}

export async function gatherFindings(
  engine: Engine,
  jobIds: readonly string[],
  options: WaitOptions,
): Promise<GatherOutcome> {
  const { clock } = options;
  const deadline = clock.now() + options.timeoutMs;
  const ids = [...new Set(jobIds)];
  const statuses = new Map<string, JobStatus>();
  const unknownById = new Map<string, Unknown>();
  let pending = ids;

  for (;;) {
    const polled = await Promise.all(
      pending.map(async (jobId) => {
        try {
          return { jobId, status: await engine.status(jobId), unknown: null };
        } catch (error) {
          // 모르는 ID는 그 ID만 따로 알린다. 엔진이 꺼진 것 같은 다른 오류는 호출 전체를 실패시킨다.
          if (isNotFound(error)) {
            return { jobId, status: null, unknown: { job_id: jobId, ...errorPayload(error) } };
          }
          throw error;
        }
      }),
    );
    for (const p of polled) {
      if (p.status !== null) statuses.set(p.jobId, p.status);
      else {
        statuses.delete(p.jobId);
        unknownById.set(p.jobId, p.unknown);
      }
    }
    // 승인 대기 중인 일도 계속 읽는다. 하루가 승인하면 다시 running이 되기 때문이다.
    pending = ids.filter((id) => {
      const state = statuses.get(id)?.state;
      return state === "running" || state === "needs_permission";
    });
    const anyRunning = pending.some((id) => statuses.get(id)?.state === "running");
    if (!anyRunning || clock.now() >= deadline) break;
    await clock.sleep(Math.max(1, Math.min(options.pollMs, deadline - clock.now())));
  }

  const known = ids.flatMap((id) => {
    const status = statuses.get(id);
    return status ? [status] : [];
  });
  const collected = await Promise.all(
    known.map(async (status): Promise<Collected> => {
      if (status.state === "running" || status.state === "needs_permission") {
        return { kind: "open" };
      }
      if (status.state === "cancelled") return { kind: "not_done", error: status.error };
      try {
        const result = await engine.result(status.jobId);
        if (status.state === "failed") {
          return { kind: "not_done", error: result.error ?? status.error };
        }
        const text = result.text ?? "";
        const parsed = parseFindings(text);
        return parsed.ok
          ? { kind: "parsed", findings: parsed.findings }
          : { kind: "unparsed", reason: parsed.reason, text: clip(text) };
      } catch (error) {
        // status와 result 사이에 일이 사라지면 그 일만 unknown으로 돌리고, 다른 일의 결과는 그대로 묶는다.
        if (isNotFound(error)) {
          return { kind: "gone", unknown: { job_id: status.jobId, ...errorPayload(error) } };
        }
        throw error;
      }
    }),
  );

  const outcome: GatherOutcome = {
    complete: false,
    workers: [],
    groups: [],
    unparsed: [],
    not_done: [],
    needs_attention: [],
    still_running: [],
    unknown: [],
  };
  const reports: WorkerReport[] = [];
  const providers = new Map<string, string>();

  known.forEach((status, i) => {
    const c = collected[i];
    if (c === undefined) return;
    const jobId = status.jobId;
    if (c.kind === "gone") {
      unknownById.set(jobId, c.unknown);
      return;
    }
    providers.set(jobId, status.provider);
    outcome.workers.push({
      job_id: jobId,
      provider: status.provider,
      model: status.model,
      state: status.state,
      findings: c.kind === "parsed" ? c.findings.length : null,
    });
    if (c.kind === "parsed") {
      reports.push({ jobId, cwd: status.cwd, findings: c.findings });
    } else if (c.kind === "unparsed") {
      outcome.unparsed.push({ job_id: jobId, reason: c.reason, text: c.text });
    } else if (c.kind === "not_done") {
      if (status.state === "failed" || status.state === "cancelled") {
        outcome.not_done.push({ job_id: jobId, state: status.state, error: c.error });
      }
    } else if (status.state === "needs_permission") {
      outcome.needs_attention.push({ job_id: jobId, state: "needs_permission" });
    } else {
      outcome.still_running.push(jobId);
    }
  });

  outcome.groups = groupFindings(reports).map((g) => ({
    file: g.file,
    line_from: g.lineFrom,
    line_to: g.lineTo,
    reporters: g.reporters,
    of: reports.length,
    severity: g.severity,
    items: g.items.map((item) => ({
      job_id: item.jobId,
      provider: providers.get(item.jobId) ?? "",
      file: item.file,
      line: item.line,
      severity: item.severity,
      content: item.content,
    })),
  }));
  outcome.unknown = ids.flatMap((id) => {
    const u = unknownById.get(id);
    return u ? [u] : [];
  });
  outcome.complete = outcome.still_running.length === 0 && outcome.needs_attention.length === 0;
  return outcome;
}
