// 끝나기를 기다리는 도구.
import * as z from "zod";
import { EngineError, type EngineErrorCode } from "../../engine/types.js";
import { gatherFindings } from "../gather.js";
import { NETWORK_OUTPUT } from "../instructions.js";
import { run } from "../tool-result.js";
import { clampWaitSeconds, waitForJobs } from "../wait.js";
import type { RegisterTools } from "./context.js";

export const registerWaitTools: RegisterTools = (server, context) => {
  const { engine, waitMaxSeconds, waitPollMs, clock } = context;

  server.registerTool(
    "gather",
    {
      title: "같은 일의 결과 모아 묶기",
      description: `assign_same으로 맡긴 일이 전부 끝날 때까지(done, failed, cancelled) 기다린 뒤, 일꾼들의 지적을 같은 위치(같은 파일, 가까운 줄)끼리 묶어 돌려준다. 묶기는 코드가 규칙대로 하고 판단은 하지 않는다. groups는 여러 일꾼이 함께 짚은 위치가 먼저 나오고, reporters는 그 위치를 짚은 일꾼 수, of는 형식대로 답한 일꾼 수다. 한 번에 최대 ${waitMaxSeconds}초 기다리고, 그 안에 다 끝나지 않으면 그때까지 끝난 일만 묶어 돌려준다. still_running이 남아 있으면 같은 job_ids로 gather를 다시 부른다(매번 처음부터 다시 모은다). complete가 true면 더 기다릴 일이 없다. unparsed는 답변이 형식에 맞지 않아 묶지 못한 일이다. unparsed의 text를 직접 읽거나 steer로 형식대로 다시 써 달라고 요청한다. not_done은 실패했거나 중단된 일이다. needs_attention은 일꾼이 권한 승인을 기다리는 일이다. 이 일은 저절로 진행되지 않으므로 하루에게 Paseo 앱에서 승인해 달라고 하거나 cancel로 중단한다. 모르는 작업 ID는 unknown에, 엔진이 꺼져 지금 읽지 못한 일은 unavailable에 따로 나온다. workers 항목의 ${NETWORK_OUTPUT}`,
      inputSchema: z.object({
        job_ids: z
          .array(z.string().min(1))
          .min(1)
          .max(10)
          .describe("assign_same이 돌려준 job_ids. 중복은 하나로 본다"),
        timeout_seconds: z
          .number()
          .positive()
          .optional()
          .describe(`기다릴 최대 시간(초). 생략하거나 상한보다 크면 ${waitMaxSeconds}초`),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ job_ids, timeout_seconds }) =>
      run(async () => {
        const timeoutSeconds = clampWaitSeconds(timeout_seconds, waitMaxSeconds);
        const outcome = await gatherFindings(engine, job_ids, {
          timeoutMs: timeoutSeconds * 1000,
          pollMs: waitPollMs,
          clock,
        });
        if (outcome.workers.length === 0) {
          throwIfUnavailable(outcome.unavailable);
          throw new EngineError(
            "job_not_found",
            `넣은 작업 ID를 하나도 찾지 못했습니다 (${outcome.unknown.map((u) => u.job_id).join(", ")}). assign_same이 돌려준 job_ids를 그대로 넣었는지 확인하세요.`,
          );
        }
        return { ...outcome, timeout_seconds: timeoutSeconds };
      }),
  );

  server.registerTool(
    "wait",
    {
      title: "끝날 때까지 기다리기",
      description: `맡긴 일 중 하나라도 끝나면(done, failed, cancelled) 바로 돌아온다. finished에는 끝난 일의 상태와 답변(text)·오류가 함께 들어 있어 result를 따로 부를 필요가 없다. needs_attention은 일꾼이 권한 승인을 기다리는 일이다. 이 일은 저절로 진행되지 않으므로 하루에게 Paseo 앱에서 승인해 달라고 하거나 cancel로 중단하고, 처리될 때까지 다음 wait의 job_ids에서 뺀다. still_running이 남아 있으면 그 ID로 wait를 다시 부른다. 한 번에 최대 ${waitMaxSeconds}초 기다리고, 그 안에 아무 일도 끝나지 않으면 timed_out이 true다. 이때는 같은 ID로 다시 부르면 된다. 모르는 작업 ID는 unknown에, 엔진이 꺼져 지금 읽지 못한 일은 unavailable에 따로 나온다. finished 항목의 ${NETWORK_OUTPUT}`,
      inputSchema: z.object({
        job_ids: z.array(z.string().min(1)).min(1).max(20).describe("기다릴 작업 ID 목록"),
        timeout_seconds: z
          .number()
          .positive()
          .optional()
          .describe(`기다릴 최대 시간(초). 생략하거나 상한보다 크면 ${waitMaxSeconds}초`),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ job_ids, timeout_seconds }) =>
      run(async () => {
        const timeoutSeconds = clampWaitSeconds(timeout_seconds, waitMaxSeconds);
        const outcome = await waitForJobs(engine, job_ids, {
          timeoutMs: timeoutSeconds * 1000,
          pollMs: waitPollMs,
          clock,
        });
        const knownCount =
          outcome.finished.length + outcome.needs_attention.length + outcome.still_running.length;
        if (knownCount === 0) {
          throwIfUnavailable(outcome.unavailable);
          throw new EngineError(
            "job_not_found",
            `넣은 작업 ID를 하나도 찾지 못했습니다 (${outcome.unknown.map((u) => u.job_id).join(", ")}). assign 또는 assign_many가 돌려준 작업 ID를 그대로 넣었는지 확인하세요.`,
          );
        }
        return { ...outcome, timeout_seconds: timeoutSeconds };
      }),
  );
};

/** 찾은 일이 하나도 없고 엔진이 꺼진 탓이면 "없는 작업"이 아니라 그 이유를 알린다. */
function throwIfUnavailable(unavailable: readonly { error: string; message: string }[]): void {
  const first = unavailable[0];
  if (first) throw new EngineError(first.error as EngineErrorCode, first.message);
}
