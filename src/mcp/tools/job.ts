// 맡긴 일 하나를 보고 다루는 도구.
import * as z from "zod";
import { approvalView } from "../approvals.js";
import { HEALTH_OUTPUT, NETWORK_OUTPUT } from "../instructions.js";
import { run } from "../tool-result.js";
import type { RegisterTools } from "./context.js";

export function toSeconds(ms: number | null): number | null {
  return ms === null ? null : Math.round(ms / 1000);
}

const jobIdInput = z.object({
  job_id: z.string().min(1).describe("일을 맡길 때 받은 작업 ID"),
});

export const registerJobTools: RegisterTools = (server, { engine }) => {
  server.registerTool(
    "status",
    {
      title: "작업 상태",
      description: `작업 하나의 현재 상태를 확인한다. needs_permission이면 approvals에 답을 기다리는 요청이 있다. progress는 마지막 도구, 호출 수, 모델의 마지막 활동 시각이다. progress.recent는 이 턴의 최근 도구 호출 5개(tool, target은 명령이나 경로 120자, at), progress.message는 모델이 마지막으로 쓴 글 300자다. 채우지 않는 공급자는 null이다. state가 running일 때 progress.phase가 queued면 앞 작업을 기다리는 중, waiting_api면 외부 API의 답을 기다리는 중, retrying이면 한도나 일시 오류 뒤 다시 하려고 기다리는 중이다(next_retry_at). requests, retries, last_http_status, last_ok_at, waited_s는 채우는 공급자만 있고 나머지는 null이다. edited에는 파일 도구로 고친 파일만 나온다. ${HEALTH_OUTPUT} ${NETWORK_OUTPUT}`,
      inputSchema: jobIdInput,
      annotations: { readOnlyHint: true },
    },
    async ({ job_id }) =>
      run(async () => {
        const s = await engine.status(job_id);
        return {
          job_id: s.jobId,
          state: s.state,
          provider: s.provider,
          role: s.role,
          title: s.title,
          model: s.model,
          mode: s.mode,
          cwd: s.cwd,
          created_at: s.createdAt,
          updated_at: s.updatedAt,
          turn_started_at: s.turnStartedAt,
          elapsed_s: toSeconds(s.elapsedMs),
          health: s.health,
          stalled_at: s.stalledAt,
          heartbeat_at: s.heartbeatAt,
          typical_s: toSeconds(s.typicalMs),
          error: s.error,
          capabilities: { live_steer: s.capabilities.liveSteer, cancel: s.capabilities.cancel },
          network: s.network,
          approvals: s.approvals.map(approvalView),
          progress: {
            last_tool: s.progress.lastTool,
            tool_calls: s.progress.toolCalls,
            last_activity_at: s.progress.lastActivityAt,
            phase: s.progress.phase ?? null,
            requests: s.progress.requests ?? null,
            retries: s.progress.retries ?? null,
            retry_reason: s.progress.retryReason ?? null,
            last_http_status: s.progress.lastHttpStatus ?? null,
            last_ok_at: s.progress.lastOkAt ?? null,
            next_retry_at: s.progress.nextRetryAt ?? null,
            waited_s:
              s.progress.waitedMs === undefined ? null : Math.round(s.progress.waitedMs / 1000),
            recent: s.progress.recent ?? null,
            message: s.progress.message ?? null,
          },
          refusals: s.refusals,
          grants: s.grants,
          edited: s.edited,
        };
      }),
  );

  server.registerTool(
    "result",
    {
      title: "작업 결과",
      description:
        "마지막 답변을 다시 읽는다. 진행 중이면 기다리지 않고 text에 null을 돌려준다. 승인을 기다리는 요청은 status로 본다.",
      inputSchema: jobIdInput,
      annotations: { readOnlyHint: true },
    },
    async ({ job_id }) =>
      run(async () => {
        const r = await engine.result(job_id);
        return {
          job_id: r.jobId,
          state: r.state,
          text: r.text,
          error: r.error,
          network: r.network,
          refusals: r.refusals,
        };
      }),
  );

  server.registerTool(
    "steer",
    {
      title: "같은 대화에 지시 덧붙이기",
      description:
        "진행 중인 일에 지시를 보태거나 끝난 일을 같은 대화로 잇는다. delivery가 applied면 지시를 전달했거나 새 턴을 시작했다. queued면 지시를 접수했지만 현재 턴에 전달됐는지 확인되지 않았다. 같은 지시를 다시 보내지 않는다.",
      inputSchema: z.object({
        job_id: z.string().min(1).describe("일을 맡길 때 받은 작업 ID"),
        text: z.string().min(1).describe("덧붙일 지시문"),
      }),
    },
    async ({ job_id, text }) =>
      run(async () => {
        const { delivery } = await engine.steer(job_id, text);
        return { job_id, delivery };
      }),
  );

  server.registerTool(
    "cancel",
    {
      title: "작업 중단",
      description:
        "진행 중인 일을 중단하고 실제 상태를 돌려준다. 보통 cancelled지만, 그 사이 끝났으면 done이나 failed이고, 10초 안에 멈추지 않으면 running이다. dropped_instructions는 시작하기 전에 함께 버린 지시의 수다.",
      inputSchema: jobIdInput,
      annotations: { destructiveHint: true },
    },
    async ({ job_id }) =>
      run(async () => {
        const { state, error, droppedInstructions } = await engine.cancel(job_id);
        return {
          job_id,
          state,
          dropped_instructions: droppedInstructions,
          ...(error && { error }),
        };
      }),
  );
};
