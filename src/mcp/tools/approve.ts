// 막힌 폴더와 도메인을 열어 주고 일을 잇는 도구.
import { realpath } from "node:fs/promises";
import * as z from "zod";
import { sensitiveReason } from "../../approval/sensitive-folders.js";
import { assertDirectory } from "../../engine/cwd.js";
import type { Grants } from "../../engine/types.js";
import { parseDomains } from "../../network/domains.js";
import { run, ToolError } from "../tool-result.js";
import type { RegisterTools } from "./context.js";

const approveShape = {
  job_id: z.string().min(1).describe("권한을 열어 줄, 끝난 gemini 작업의 ID"),
  folders: z
    .array(
      z.object({
        path: z
          .string()
          .min(1)
          .describe("열어 줄 폴더의 절대 경로. 파일이 막혔으면 그 파일이 든 폴더"),
        access: z.enum(["read", "write"]).describe("read는 읽기만, write는 읽기와 쓰기"),
      }),
    )
    .max(10)
    .optional()
    .describe("열어 줄 폴더. 일에 필요한 가장 좁은 폴더를 고른다"),
  domains: z
    .array(z.string())
    .optional()
    .describe("열어 줄 도메인 이름. 형식은 assign의 network.domains와 같다"),
  text: z
    .string()
    .min(1)
    .optional()
    .describe("이어서 할 일에 대한 추가 지시. 생략하면 막혔던 일을 이어서 하라고 전한다"),
  confirmed_by_user: z
    .boolean()
    .optional()
    .describe(
      "하루가 이 폴더를 여는 것을 이 대화에서 직접 허락했을 때만 true. confirmation_required 오류를 받으면 먼저 하루에게 묻는다",
    ),
};

export const registerApproveTools: RegisterTools = (server, { engine }) => {
  server.registerTool(
    "approve",
    {
      title: "막힌 폴더·도메인 열어 주기",
      description:
        "끝난 gemini(린) 작업에 작업 폴더 밖의 폴더나 도메인을 열어 주고 같은 대화로 일을 잇는다. refusals나 답변에 막힌 일이 있고 그 일이 꼭 필요할 때 쓴다. 열지 말지는 지휘자가 판단한다. 드라이브나 사용자 폴더 전체, 로그인 정보가 있는 폴더는 하루에게 물어야 열린다. 연 것은 그 작업에만, 작업이 이어지는 동안 계속 적용된다. 응답의 grants는 지금까지 연 것 전체다. 부른 뒤에는 같은 job_id로 wait를 부른다. codex와 claude 작업에는 쓸 수 없다.",
      inputSchema: z.object(approveShape),
    },
    async ({ job_id, folders = [], domains, text, confirmed_by_user }) =>
      run(async () => {
        const grants: Grants = { folders: [], domains: parseDomains(domains).domains };
        for (const { path, access } of folders) {
          await assertDirectory(path);
          grants.folders.push({ path: await realpath(path), access });
        }
        if (grants.folders.length === 0 && grants.domains.length === 0) {
          throw new ToolError(
            "invalid_input",
            "열어 줄 것이 없습니다. folders나 domains를 넣거나, 지시만 덧붙이려면 steer를 쓰세요.",
          );
        }
        if (confirmed_by_user !== true) {
          for (const { path } of grants.folders) {
            const reason = sensitiveReason(path);
            if (reason === null) continue;
            throw new ToolError(
              "confirmation_required",
              `"${path}"는 ${reason}라서 하루의 허락이 필요합니다. 왜 필요한지 하루에게 설명하고, 허락하면 confirmed_by_user를 true로 넣어 다시 부르세요.`,
            );
          }
        }
        const total = await engine.grant(job_id, grants, continueText(grants, text));
        return { job_id, state: "running", grants: total };
      }),
  );
};

function continueText(grants: Grants, text: string | undefined): string {
  const opened = [
    ...grants.folders.map((f) => `- ${f.path} (${f.access === "write" ? "read/write" : "read"})`),
    ...grants.domains.map((domain) => `- ${domain} (network)`),
  ];
  return `These were opened for you:\n${opened.join("\n")}\n\n${text ?? "막혔던 일을 이어서 끝내세요."}`;
}
