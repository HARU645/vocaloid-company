// 끝나기를 기다리는 도구.
import type { ServerContext } from "@modelcontextprotocol/server";
import * as z from "zod";
import { EngineError, type EngineErrorCode } from "../../engine/types.js";
import { gatherFindings } from "../gather.js";
import { WAIT_AFTER_ANSWER } from "../instructions.js";
import { run } from "../tool-result.js";
import { clampWaitSeconds, waitForJobs } from "../wait.js";
import {
  CLAUDE_WAIT_MAX_SECONDS,
  clientNameFromRequest,
  waitMaxSecondsFor,
} from "../wait-limit.js";
import type { RegisterTools } from "./context.js";

export const registerWaitTools: RegisterTools = (server, context) => {
  const { engine, waitMaxSeconds, waitMaxOverride, waitPollMs, clock } = context;
  const limits = `Claude 앱은 최대 ${waitMaxOverride ?? CLAUDE_WAIT_MAX_SECONDS}초, 그 밖은 최대 ${waitMaxOverride ?? waitMaxSeconds}초`;
  const timeout = z
    .number()
    .positive()
    .optional()
    .describe(`기다릴 시간(초). 생략하면 앱별 상한까지 기다린다. ${limits}.`);
  const secondsFor = (ctx: ServerContext, requested: number | undefined) =>
    clampWaitSeconds(
      requested,
      waitMaxOverride ?? waitMaxSecondsFor(clientNameFromRequest(ctx, server), waitMaxSeconds),
    );

  server.registerTool(
    "gather",
    {
      title: "같은 일의 결과 모아 묶기",
      description: `assign_same의 리뷰를 같은 파일의 가까운 줄끼리 묶는다. needs_attention에 승인 요청이 있어도 다른 일이 실행 중이면 기다린다. ${limits}. 승인 대기만 남으면 바로 돌아온다. approve로 답한 뒤 처음 받은 job_ids 전체로 다시 부른다. complete가 true면 수집이 끝났다. groups의 reporters는 해당 위치를 짚은 수, of는 형식에 맞게 답한 수다. unparsed는 직접 읽어야 하는 답변이고 not_done은 실패하거나 중단된 일이다.`,
      inputSchema: z.object({
        job_ids: z
          .array(z.string().min(1))
          .min(1)
          .max(10)
          .describe("assign_same이 돌려준 job_ids. 중복은 하나로 본다"),
        timeout_seconds: timeout,
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ job_ids, timeout_seconds }, ctx) =>
      run(async () => {
        const timeoutSeconds = secondsFor(ctx, timeout_seconds);
        const outcome = await gatherFindings(engine, job_ids, {
          timeoutMs: timeoutSeconds * 1000,
          pollMs: waitPollMs,
          clock,
        });
        if (outcome.workers.length === 0) {
          throwIfUnavailable(outcome.unavailable);
          throw new EngineError(
            "job_not_found",
            `넣은 작업 ID를 하나도 찾지 못했습니다. ${outcome.unknown[0]?.message ?? "작업 ID를 확인하세요."}`,
          );
        }
        return { ...outcome, timeout_seconds: timeoutSeconds };
      }),
  );

  server.registerTool(
    "wait",
    {
      title: "끝날 때까지 기다리기",
      description: `하나라도 끝나거나 승인을 요청하면 바로 돌아온다. finished에서 답변과 오류를 읽는다. needs_attention의 approvals는 approve로 답한다. ${WAIT_AFTER_ANSWER} still_running에 남은 ID도 함께 넣는다. ${limits}. 시간이 다 되면 timed_out이 true다. running에는 still_running의 경과(elapsed_s), 건강 판정(health), 보통 걸리는 시간(typical_s)이 있다. unknown은 모르는 ID이고 unavailable은 지금 읽지 못한 일이다.`,
      inputSchema: z.object({
        job_ids: z.array(z.string().min(1)).min(1).max(20).describe("기다릴 작업 ID 목록"),
        timeout_seconds: timeout,
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ job_ids, timeout_seconds }, ctx) =>
      run(async () => {
        const timeoutSeconds = secondsFor(ctx, timeout_seconds);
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
            `넣은 작업 ID를 하나도 찾지 못했습니다. ${outcome.unknown[0]?.message ?? "작업 ID를 확인하세요."}`,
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
