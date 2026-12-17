// "하나라도 끝나면 반환"하는 대기. 엔진의 status만 주기적으로 읽으므로 어떤 엔진이든 같게 동작한다.
import {
  type Engine,
  EngineError,
  type JobState,
  type JobStatus,
  type NetworkGrant,
  type Refusal,
} from "../engine/types.js";
import { type ApprovalView, approvalView } from "./approvals.js";
import { errorPayload } from "./tool-result.js";

export const WAIT_MAX_ENV = "VOCALOID_WAIT_MAX_SECONDS";
export const DEFAULT_WAIT_MAX_SECONDS = 45;
export const DEFAULT_WAIT_POLL_MS = 1000;

export interface WaitClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: WaitClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface WaitOptions {
  timeoutMs: number;
  pollMs: number;
  clock: WaitClock;
}

export interface WaitOutcome {
  finished: {
    job_id: string;
    state: JobState;
    text: string | null;
    error: string | null;
    network: NetworkGrant;
    refusals: Refusal[];
  }[];
  needs_attention: { job_id: string; state: "needs_permission"; approvals: ApprovalView[] }[];
  still_running: string[];
  /** still_running의 일마다 경과와 건강 판정 */
  running: {
    job_id: string;
    elapsed_s: number | null;
    health: JobStatus["health"];
    typical_s: number | null;
  }[];
  unknown: { job_id: string; error: string; message: string }[];
  /** 상태나 결과를 읽지 못한 일. 일이 없다는 뜻이 아니다 */
  unavailable: { job_id: string; error: string; message: string }[];
  timed_out: boolean;
}

export function resolveWaitMaxSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env[WAIT_MAX_ENV]);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_WAIT_MAX_SECONDS;
}

/** 요청한 대기 시간을 상한 안으로 맞춘다. 생략하면 상한까지 기다린다. */
export function clampWaitSeconds(requested: number | undefined, maxSeconds: number): number {
  return Math.min(requested ?? maxSeconds, maxSeconds);
}

const seconds = (ms: number | null) => (ms === null ? null : Math.round(ms / 1000));

const TERMINAL: ReadonlySet<JobState> = new Set(["done", "failed", "cancelled"]);

export async function waitForJobs(
  engine: Engine,
  jobIds: readonly string[],
  options: WaitOptions,
): Promise<WaitOutcome> {
  const { clock } = options;
  const deadline = clock.now() + options.timeoutMs;
  const unknown: WaitOutcome["unknown"] = [];
  const unavailable: WaitOutcome["unavailable"] = [];
  const setAside = (jobId: string, error: unknown) => {
    if (!(error instanceof EngineError)) throw error;
    const list = error.code === "job_not_found" ? unknown : unavailable;
    list.push({ job_id: jobId, ...errorPayload(error) });
  };
  let pending = [...new Set(jobIds)];

  for (;;) {
    const states = await Promise.all(
      pending.map(async (jobId) => {
        try {
          return await engine.status(jobId);
        } catch (error) {
          setAside(jobId, error);
          return null;
        }
      }),
    );
    const known = states.filter((s) => s !== null);
    const terminal = known.filter((s) => TERMINAL.has(s.state));
    const attention: Pick<JobStatus, "jobId" | "approvals">[] = known.filter(
      (s) => s.state === "needs_permission",
    );
    const running = known.filter((s) => s.state === "running").map((s) => s.jobId);

    const timedOut = clock.now() >= deadline;
    if (terminal.length > 0 || attention.length > 0 || running.length === 0 || timedOut) {
      const results = await Promise.all(
        terminal.map(async ({ jobId }) => {
          try {
            const { state, text, error, network, refusals } = await engine.result(jobId);
            if (state === "needs_permission") {
              const { approvals } = await engine.status(jobId);
              return { jobId, approvals };
            }
            return { job_id: jobId, state, text, error, network, refusals };
          } catch (error) {
            setAside(jobId, error);
            return null;
          }
        }),
      );
      // status와 result 사이에 steer로 다시 돌기 시작한 일은 result의 상태로 다시 나눈다.
      const settled = results.filter((r): r is NonNullable<typeof r> => r !== null);
      const finished: WaitOutcome["finished"] = [];
      for (const r of settled) {
        if (r.approvals) attention.push(r);
        else if (r.state === "running") running.push(r.job_id);
        else finished.push(r);
      }
      return {
        finished,
        needs_attention: attention.map((s) => ({
          job_id: s.jobId,
          state: "needs_permission",
          approvals: s.approvals.map(approvalView),
        })),
        still_running: running,
        running: running.map((jobId) => {
          const s = known.find((item) => item.jobId === jobId);
          return {
            job_id: jobId,
            elapsed_s: seconds(s?.elapsedMs ?? null),
            health: s?.health ?? null,
            typical_s: seconds(s?.typicalMs ?? null),
          };
        }),
        unknown,
        unavailable,
        timed_out:
          timedOut && finished.length === 0 && attention.length === 0 && running.length > 0,
      };
    }
    pending = running;
    await clock.sleep(Math.max(1, Math.min(options.pollMs, deadline - clock.now())));
  }
}
