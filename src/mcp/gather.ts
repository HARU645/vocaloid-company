// "전부 끝날 때까지" 기다린 뒤 일꾼들의 지적을 묶어 돌려준다. wait와 같은 시계로 엔진의 status를 주기적으로 읽는다.
import {
  type Engine,
  EngineError,
  type JobState,
  type JobStatus,
  type NetworkGrant,
  type Refusal,
} from "../engine/types.js";
import {
  type Finding,
  groupFindings,
  parseFindings,
  type Severity,
  type WorkerReport,
} from "../review/findings.js";
import { approvalView } from "./approvals.js";
import { errorPayload } from "./tool-result.js";
import type { WaitOptions, WaitOutcome } from "./wait.js";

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
    network: NetworkGrant | null;
    refusals: Refusal[] | null;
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
  needs_attention: WaitOutcome["needs_attention"];
  still_running: string[];
  unknown: { job_id: string; error: string; message: string }[];
  /** 상태나 결과를 읽지 못한 일. 일이 없다는 뜻이 아니다 */
  unavailable: { job_id: string; error: string; message: string }[];
}

type Unknown = GatherOutcome["unknown"][number];

type Collected =
  | { kind: "parsed"; findings: Finding[]; refusals: Refusal[] | null }
  | { kind: "unparsed"; reason: string; text: string; refusals: Refusal[] | null }
  | { kind: "not_done"; state: "failed" | "cancelled"; error: string | null }
  | { kind: "gone" }
  | { kind: "open"; state: "running" }
  | { kind: "open"; state: "needs_permission"; approvals: JobStatus["approvals"] };

function clip(text: string): string {
  if (text.length <= UNPARSED_TEXT_LIMIT) return text;
  // 이모지 같은 서로게이트 쌍의 반쪽만 남지 않게 한 글자 앞에서 자른다.
  const cut = /[\uD800-\uDBFF]/.test(text[UNPARSED_TEXT_LIMIT - 1] ?? "")
    ? UNPARSED_TEXT_LIMIT - 1
    : UNPARSED_TEXT_LIMIT;
  return `${text.slice(0, cut)}${TRUNCATED_MARK}`;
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
  const unavailableById = new Map<string, Unknown>();
  const setAside = (jobId: string, error: unknown) => {
    if (!(error instanceof EngineError)) throw error;
    const byId = error.code === "job_not_found" ? unknownById : unavailableById;
    byId.set(jobId, { job_id: jobId, ...errorPayload(error) });
  };
  let pending = ids;

  for (;;) {
    const polled = await Promise.all(
      pending.map(async (jobId) => {
        try {
          return { jobId, status: await engine.status(jobId) };
        } catch (error) {
          setAside(jobId, error);
          return { jobId, status: null };
        }
      }),
    );
    for (const p of polled) {
      if (p.status !== null) statuses.set(p.jobId, p.status);
      else statuses.delete(p.jobId);
    }
    // 다른 연결에서 승인하면 다시 running이 되므로 승인 대기 중인 일도 계속 읽는다.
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
      if (status.state === "needs_permission") {
        return { kind: "open", state: status.state, approvals: status.approvals };
      }
      if (status.state === "running") {
        return { kind: "open", state: status.state };
      }
      if (status.state === "cancelled") {
        return { kind: "not_done", state: "cancelled", error: status.error };
      }
      try {
        const result = await engine.result(status.jobId);
        // 먼저 끝난 일은 다른 일을 기다리는 동안 다시 읽지 않는다. 그 사이 steer로 다시 돌기 시작했을 수 있어 result의 상태를 따른다.
        if (result.state === "needs_permission") {
          const { approvals } = await engine.status(status.jobId);
          return { kind: "open", state: result.state, approvals };
        }
        if (result.state === "running") {
          return { kind: "open", state: result.state };
        }
        if (result.state === "failed" || result.state === "cancelled") {
          return { kind: "not_done", state: result.state, error: result.error ?? status.error };
        }
        const text = result.text ?? "";
        const parsed = parseFindings(text);
        return parsed.ok
          ? { kind: "parsed", findings: parsed.findings, refusals: result.refusals }
          : {
              kind: "unparsed",
              reason: parsed.reason,
              text: clip(text),
              refusals: result.refusals,
            };
      } catch (error) {
        setAside(status.jobId, error);
        return { kind: "gone" };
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
    unavailable: [],
  };
  const reports: WorkerReport[] = [];
  const providers = new Map<string, string>();

  known.forEach((status, i) => {
    const c = collected[i];
    if (c === undefined) return;
    const jobId = status.jobId;
    if (c.kind === "gone") return;
    providers.set(jobId, status.provider);
    outcome.workers.push({
      job_id: jobId,
      provider: status.provider,
      model: status.model,
      state: c.kind === "open" || c.kind === "not_done" ? c.state : status.state,
      findings: c.kind === "parsed" ? c.findings.length : null,
      network: status.network,
      refusals: c.kind === "parsed" || c.kind === "unparsed" ? c.refusals : status.refusals,
    });
    if (c.kind === "parsed") {
      reports.push({ jobId, cwd: status.cwd, findings: c.findings });
    } else if (c.kind === "unparsed") {
      outcome.unparsed.push({ job_id: jobId, reason: c.reason, text: c.text });
    } else if (c.kind === "not_done") {
      outcome.not_done.push({ job_id: jobId, state: c.state, error: c.error });
    } else if (c.state === "needs_permission") {
      outcome.needs_attention.push({
        job_id: jobId,
        state: c.state,
        approvals: c.approvals.map(approvalView),
      });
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
  const inOrder = (byId: Map<string, Unknown>) =>
    ids.flatMap((id) => {
      const entry = byId.get(id);
      return entry ? [entry] : [];
    });
  outcome.unknown = inOrder(unknownById);
  outcome.unavailable = inOrder(unavailableById);
  outcome.complete =
    outcome.still_running.length === 0 &&
    outcome.needs_attention.length === 0 &&
    outcome.unavailable.length === 0;
  return outcome;
}
