// 바뀐 일 모아 보기 도구.
import * as z from "zod";
import { run, ToolError } from "../tool-result.js";
import { collectUpdates } from "../updates.js";
import type { RegisterTools } from "./context.js";

export const registerUpdateTools: RegisterTools = (server, { engine }) => {
  server.registerTool(
    "updates",
    {
      title: "바뀐 작업 모아 보기",
      description:
        "since 이후 끝난 일(finished), 승인을 기다리는 일(needs_attention), 멈춘 것 같은 일(stalled)을 한 번에 돌려준다. 작업 ID를 몰라도 된다. 하루가 '확인해'처럼 물으면 한 번 부른다. 결과 본문은 finished의 job_id를 wait에 넣어 받는다(끝난 일은 바로 돌아온다). 다음 확인에는 checked_at을 since로 넣는다. since를 생략하면 24시간 전부터 본다.",
      inputSchema: z.object({
        since: z
          .string()
          .optional()
          .describe("ISO 시각. 앞 updates의 checked_at을 넣는다. 생략하면 24시간 전"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ since }) =>
      run(async () => {
        const from = since === undefined ? undefined : new Date(since);
        if (from !== undefined && Number.isNaN(from.getTime())) {
          throw new ToolError(
            "invalid_input",
            `since "${since}"를 시각으로 읽지 못했습니다. 앞 updates의 checked_at을 그대로 넣거나 빼고 다시 부르세요.`,
          );
        }
        return { ...(await collectUpdates(engine, from)) };
      }),
  );
};
