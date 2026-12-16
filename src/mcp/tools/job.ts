// 맡긴 일 하나를 보고 다루는 도구.
import * as z from "zod";
import { NETWORK_OUTPUT } from "../instructions.js";
import { run } from "../tool-result.js";
import type { RegisterTools } from "./context.js";

const jobIdInput = z.object({
  job_id: z.string().min(1).describe("assign 또는 assign_many가 돌려준 작업 ID"),
});

export const registerJobTools: RegisterTools = (server, { engine }) => {
  server.registerTool(
    "status",
    {
      title: "작업 상태",
      description: `맡긴 일 하나의 상태를 자세히 본다. state: running, needs_permission(일꾼이 권한 승인을 기다림), done, failed, cancelled. 끝나기를 기다릴 때는 이 도구를 반복해 부르지 말고 wait를 쓴다. progress는 마지막 도구, 도구 호출 수, 마지막 움직임 시각이고 gemini만 기록한다. edited는 파일 도구로 고친 파일이고 셸로 고친 것은 빠진다. ${NETWORK_OUTPUT}`,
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
          model: s.model,
          mode: s.mode,
          cwd: s.cwd,
          created_at: s.createdAt,
          updated_at: s.updatedAt,
          error: s.error,
          capabilities: { live_steer: s.capabilities.liveSteer, cancel: s.capabilities.cancel },
          network: s.network,
          progress: s.progress && {
            last_tool: s.progress.lastTool,
            tool_calls: s.progress.toolCalls,
            last_activity_at: s.progress.lastActivityAt,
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
      description: `끝난 일의 마지막 답변을 받는다. 아직 진행 중이면 text 없이 state만 돌려준다. 기다리지 않는다. wait가 이미 답변을 돌려줬다면 다시 부를 필요가 없다. ${NETWORK_OUTPUT}`,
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
      title: "진행 중인 일에 지시 덧붙이기",
      description:
        "맡긴 일에 지시를 덧붙인다. delivery가 applied면 진행 중인 턴에 바로 들어갔고, queued면 지금 턴이 끝난 뒤 처리된다. 방향을 완전히 바꿀 때는 cancel 후 새로 맡기는 편이 낫다.",
      inputSchema: z.object({
        job_id: z.string().min(1).describe("assign 또는 assign_many가 돌려준 작업 ID"),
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
        const { state, droppedInstructions } = await engine.cancel(job_id);
        return {
          job_id,
          state,
          ...(droppedInstructions !== null ? { dropped_instructions: droppedInstructions } : {}),
        };
      }),
  );
};
