// "하나라도 끝나면 반환"하는 대기. 엔진의 status만 주기적으로 읽으므로 어떤 엔진이든 같게 동작한다.
import { type Engine, EngineError, type JobState, type NetworkGrant } from "../engine/types.js";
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
    network: NetworkGrant | null;
  }[];
  needs_attention: { job_id: string; state: "needs_permission" }[];
  still_running: string[];
  unknown: { job_id: string; error: string; message: string }[];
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

const TERMINAL: ReadonlySet<JobState> = new Set(["done", "failed", "cancelled"]);

export async function waitForJobs(
  engine: Engine,
  jobIds: readonly string[],
  options: WaitOptions,
): Promise<WaitOutcome> {
  const { clock } = options;
  const deadline = clock.now() + options.timeoutMs;
  const unknown: WaitOutcome["unknown"] = [];
  let pending = [...new Set(jobIds)];

  for (;;) {
    const states = await Promise.all(
      pending.map(async (jobId) => {
        try {
          const status = await engine.status(jobId);
          return { jobId, state: status.state, network: status.network };
        } catch (error) {
          // 모르는 ID는 그 ID만 따로 알린다. 엔진이 꺼진 것 같은 다른 오류는 호출 전체를 실패시킨다.
          if (error instanceof EngineError && error.code === "job_not_found") {
            unknown.push({ job_id: jobId, ...errorPayload(error) });
            return { jobId, state: null, network: null };
          }
          throw error;
        }
      }),
    );
    const known = states.filter(
      (s): s is { jobId: string; state: JobState; network: NetworkGrant | null } =>
        s.state !== null,
    );
    const terminal = known.filter((s) => TERMINAL.has(s.state));
    const attention = known.filter((s) => s.state === "needs_permission");
    const running = known.filter((s) => s.state === "running").map((s) => s.jobId);

    const timedOut = clock.now() >= deadline;
    if (terminal.length > 0 || attention.length > 0 || running.length === 0 || timedOut) {
      const results = await Promise.all(
        terminal.map(async ({ jobId, state, network }) => {
          if (state === "cancelled") {
            return { job_id: jobId, state, text: null, error: null, network };
          }
          try {
            const r = await engine.result(jobId);
            return {
              job_id: jobId,
              state: r.state,
              text: r.text,
              error: r.error,
              network: r.network,
            };
          } catch (error) {
            // status와 result 사이에 일이 사라지면 그 일만 unknown으로 돌리고, 다른 일의 결과는 그대로 돌려준다.
            if (error instanceof EngineError && error.code === "job_not_found") {
              unknown.push({ job_id: jobId, ...errorPayload(error) });
              return null;
            }
            throw error;
          }
        }),
      );
      // status와 result 사이에 steer로 다시 돌기 시작한 일은 result의 상태로 다시 나눈다.
      const settled = results.filter((r): r is NonNullable<typeof r> => r !== null);
      const finished = settled.filter((r) => TERMINAL.has(r.state));
      const reattention = settled.filter((r) => r.state === "needs_permission");
      const rerunning = settled.filter((r) => r.state === "running").map((r) => r.job_id);
      return {
        finished,
        needs_attention: [
          ...attention.map((s) => s.jobId),
          ...reattention.map((r) => r.job_id),
        ].map((job_id) => ({ job_id, state: "needs_permission" as const })),
        still_running: [...running, ...rerunning],
        unknown,
        timed_out: finished.length === 0 && attention.length === 0 && running.length > 0,
      };
    }
    pending = running;
    await clock.sleep(Math.max(1, Math.min(options.pollMs, deadline - clock.now())));
  }
}
