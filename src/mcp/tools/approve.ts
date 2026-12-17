// 진행 중인 요청에 답하거나 끝난 작업의 권한을 넓혀 잇는다.
import { realpath } from "node:fs/promises";
import * as z from "zod";
import { sensitiveReason } from "../../approval/sensitive-folders.js";
import { assertDirectory } from "../../engine/cwd.js";
import type { AnswerOutcome, Grants } from "../../engine/types.js";
import { parseDomains } from "../../network/domains.js";
import { approvalView, sensitiveRequestReason } from "../approvals.js";
import { APPROVAL_RULES, WAIT_AFTER_ANSWER } from "../instructions.js";
import { run, ToolError } from "../tool-result.js";
import type { RegisterTools } from "./context.js";

const approveShape = {
  job_id: z.string().min(1).describe("승인을 기다리거나 끝난 작업의 ID"),
  request_id: z.string().min(1).optional().describe("approvals에서 고른 요청 하나의 ID"),
  decision: z.enum(["allow", "deny"]).optional().describe("allow는 한 번 허용하고 deny는 거절한다"),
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
    .describe(
      "deny일 때는 거절 이유다. 폴더나 도메인을 열 때는 이어서 할 지시다. allow일 때는 뺀다",
    ),
  confirmed_by_user: z
    .boolean()
    .optional()
    .describe("하루가 이 대화에서 해당 요청을 직접 허락했을 때만 true로 넣는다"),
};

export const registerApproveTools: RegisterTools = (server, { engine }) => {
  server.registerTool(
    "approve",
    {
      title: "승인 요청에 답하거나 폴더·도메인 열기",
      description: `Codex가 승인을 기다리면 request_id와 decision으로 한 건씩 답한다. 1시간 안에 답하지 않으면 자동으로 거절된다. 허용한 명령은 샌드박스 밖에서 모든 폴더와 인터넷에 접근할 수 있다. 명령 전체와 실행 폴더를 확인한다. 웹 페이지를 읽는 명령은 거절한다.
${APPROVAL_RULES}
응답의 applied가 true면 이번 답이 적용됐다. decision은 실제 결정이며 확인할 수 없으면 null이다. approvals는 아직 남은 요청이다.
끝난 작업에서 막힌 일을 이으려면 별도로 folders나 domains를 넣는다. 권한은 같은 작업을 잇는 동안 유지된다. grants는 지금까지 연 권한 전체다. 도메인은 claude와 gemini에만 열 수 있다. claude는 도메인을 여는 순간부터 셸을 쓸 수 없다. 같은 job_id로 wait를 부른다.`,
      inputSchema: z.object(approveShape),
    },
    async ({ job_id, request_id, decision, folders, domains, text, confirmed_by_user }) =>
      run(async () => {
        if (request_id !== undefined || decision !== undefined) {
          if (folders !== undefined || domains !== undefined) {
            throw new ToolError(
              "invalid_input",
              "승인 답과 추가 권한을 함께 넣었습니다. folders나 domains는 작업이 끝난 뒤 approve로 따로 요청하세요.",
            );
          }
          if (request_id === undefined || decision === undefined) {
            throw new ToolError(
              "invalid_input",
              "승인 요청 ID나 결정이 빠졌습니다. request_id와 decision을 함께 넣으세요.",
            );
          }
          if (decision === "allow" && text !== undefined) {
            throw new ToolError(
              "invalid_input",
              "allow에는 text를 넣을 수 없습니다. 추가 지시는 steer로 보내세요.",
            );
          }
          if (decision === "allow" && confirmed_by_user !== true) {
            const status = await engine.status(job_id);
            const request = status.approvals.find((item) => item.id === request_id);
            if (!request) {
              throw new ToolError(
                "invalid_input",
                "이미 끝났거나 시한이 지난 요청일 수 있습니다. status에서 남은 요청을 확인하세요.",
              );
            }
            const reason = await sensitiveRequestReason(request);
            if (reason !== null) requireConfirmation(reason);
          }
          const outcome = await engine.answer(job_id, {
            requestId: request_id,
            decision,
            reason: text ?? null,
          });
          return {
            job_id,
            request_id,
            applied: outcome.applied,
            decision: outcome.decision,
            state: outcome.state,
            approvals: outcome.approvals.map(approvalView),
            message: answerMessage(outcome, request_id),
          };
        }
        const grants: Grants = { folders: [], domains: parseDomains(domains).domains };
        for (const { path, access } of folders ?? []) {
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
            if (reason !== null) requireConfirmation(`"${path}" (${reason})`);
          }
        }
        const total = await engine.grant(job_id, grants, continueText(grants, text));
        return { job_id, state: "running", grants: total };
      }),
  );
};

function answerMessage(outcome: AnswerOutcome, requestId: string): string {
  if (outcome.applied) return WAIT_AFTER_ANSWER;
  if (outcome.decision !== null) {
    return `이번 답이 적용되기 전에 요청이 이미 ${outcome.decision === "allow" ? "허용" : "거절"}됐다. ${WAIT_AFTER_ANSWER}`;
  }
  const pending = outcome.approvals.some((request) => request.id === requestId);
  const reason = pending
    ? "요청이 아직 대기 중이라 이번 답의 적용을 확인하지 못했다."
    : "이번 답은 적용되지 않았고 실제 결정은 확인할 수 없다.";
  return `${reason} ${WAIT_AFTER_ANSWER}`;
}

function requireConfirmation(reason: string): never {
  throw new ToolError(
    "confirmation_required",
    `요청 범위에 ${reason}이 포함되어 하루의 허락이 필요합니다. 하루에게 이유를 설명하고 허락을 받으면 confirmed_by_user를 true로 넣어 다시 부르세요.`,
  );
}

function continueText(grants: Grants, text: string | undefined): string {
  const opened = [
    ...grants.folders.map((f) => `- ${f.path} (${f.access === "write" ? "read/write" : "read"})`),
    ...grants.domains.map((domain) => `- ${domain} (network)`),
  ];
  return `These were opened for you:\n${opened.join("\n")}\n\n${text ?? "막혔던 일을 이어서 끝내세요."}`;
}
