// 도는 일이 움직이는지 판정한다. 공급자마다 다른 것은 드라이버가 준 기준 시간뿐이다.
import type { Health } from "../types.js";
import type { JobStateFile } from "./job-store.js";

export const DEFAULT_STALL_AFTER_MS = 10 * 60_000;
export const HEARTBEAT_MS = 30_000;
/** 생존 신호를 이만큼 못 받으면 실행기가 멈춘 것으로 본다. 쓰기가 몇 번 밀려도 잘못 판정하지 않을 만큼 둔다 */
export const RUNNER_LOST_AFTER_MS = 3 * 60_000;
export const QUIET_AFTER_MS = 2 * 60_000;

export type HealthInput = Pick<
  JobStateFile,
  "state" | "approvals" | "progress" | "turnStartedAt" | "heartbeatAt"
>;

/** 끝난 일은 null. */
export function judgeHealth(
  state: HealthInput,
  stallAfterMs: number | undefined,
  now: number,
): Health | null {
  if (state.state !== "running") return null;
  const heartbeat = parse(state.heartbeatAt);
  if (heartbeat !== null && now - heartbeat > RUNNER_LOST_AFTER_MS) return "runner_lost";
  if ((state.approvals ?? []).length > 0) return "waiting_approval";
  const phase = state.progress.phase;
  if (phase === "queued" || phase === "retrying") return "waiting";
  const since = parse(state.progress.lastActivityAt) ?? parse(state.turnStartedAt);
  if (since === null) return "active";
  const idle = now - since;
  if (idle > (stallAfterMs ?? DEFAULT_STALL_AFTER_MS)) return "stalled";
  if (idle > QUIET_AFTER_MS) return "quiet";
  return "active";
}

/** 도는 일은 지금까지, 끝난 일은 턴 시작부터 마지막 기록까지. */
export function elapsedMs(
  state: Pick<JobStateFile, "state" | "turnStartedAt" | "updatedAt">,
  now: number,
): number | null {
  const start = parse(state.turnStartedAt);
  if (start === null) return null;
  const end = state.state === "running" ? now : (parse(state.updatedAt) ?? now);
  return Math.max(0, end - start);
}

function parse(at: string | null | undefined): number | null {
  if (!at) return null;
  const value = Date.parse(at);
  return Number.isNaN(value) ? null : value;
}
