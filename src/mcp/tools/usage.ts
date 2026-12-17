import * as z from "zod";
import { run } from "../tool-result.js";
import type { RegisterTools } from "./context.js";

export const registerUsageTools: RegisterTools = (server, { engine }) => {
  server.registerTool(
    "usage",
    {
      title: "일꾼 사용량 확인",
      description:
        "공급자와 모델별로 일꾼이 쓴 토큰 수다. 구독 한도의 남은 양은 아니다. 공급자마다 캐시를 세는 방식이 다르다. requests는 모델에 보낸 요청 수이고 세는 공급자(gemini-api)만 나온다. 작업 하나의 요청 수는 job_ids로 본다.",
      inputSchema: z.object({
        hours: z
          .number()
          .positive()
          .max(720)
          .default(24)
          .describe("최근 몇 시간 안에 만들거나 갱신한 일을 셀지"),
        job_ids: z
          .array(z.string().min(1))
          .min(1)
          .max(50)
          .optional()
          .describe("지정하면 hours와 관계없이 이 일들만 센다"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ hours, job_ids }) =>
      run(async () => {
        const report = await engine.usage({
          since: new Date(Date.now() - hours * 3_600_000),
          ...(job_ids && { jobIds: job_ids }),
        });
        return {
          ...report,
          groups: report.groups.map(({ usage, ...group }) => ({
            ...group,
            usage: {
              input: usage.input,
              cache_read: usage.cacheRead,
              cache_write: usage.cacheWrite,
              output: usage.output,
              ...(usage.requests !== undefined && { requests: usage.requests }),
            },
          })),
        };
      }),
  );
};
