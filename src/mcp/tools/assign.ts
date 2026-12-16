// 일을 맡기는 도구. 하나, 서로 다른 여러 일, 같은 일 여러 명.
import * as z from "zod";
import type { Engine, NetworkGrant } from "../../engine/types.js";
import { FINDINGS_INSTRUCTION } from "../../review/findings.js";
import { loadRoles, type RoleSet } from "../../roles/roles.js";
import {
  type AssignItem,
  assignItemSchema,
  assignItemShape,
  networkInput,
  toStartInput,
  usesRole,
} from "../assign.js";
import { FLOW } from "../instructions.js";
import { errorPayload, noticesField, run } from "../tool-result.js";
import type { RegisterTools } from "./context.js";

const { role, provider, model, thinking, mode, title } = assignItemShape;
const sameWorkerSchema = z.object({ role, provider, model, thinking, mode });

export const registerAssignTools: RegisterTools = (server, { engine, rolesDir, notices }) => {
  server.registerTool(
    "assign",
    {
      title: "일 맡기기",
      description: `PC의 코딩 에이전트(Codex, Claude Code, Gemini) 하나에게 일을 맡긴다. role(역할 이름)과 provider(공급자) 중 하나만 넣는다. 인터넷은 기본으로 꺼져 있고, 필요하면 network.domains에 열 도메인을 적는다. 응답의 network는 실제로 열린 도메인이다. 기다리지 않고 바로 작업 ID를 돌려준다. 여러 일을 한 번에 맡기려면 assign_many를 쓴다. ${FLOW}`,
      inputSchema: assignItemSchema,
    },
    async (input) =>
      run(async () => {
        const roles = usesRole(input) ? await loadRoles(rolesDir) : null;
        const startInput = toStartInput(input, roles);
        const { jobId } = await engine.start(startInput);
        return {
          job_id: jobId,
          state: "running",
          ...(input.role !== undefined ? { role: input.role } : {}),
          network: startInput.network,
          ...(await noticesField(notices)),
        };
      }),
  );

  server.registerTool(
    "assign_many",
    {
      title: "여러 일 한 번에 맡기기",
      description: `서로 다른 일 1~10개를 동시에 맡긴다. 항목 형식은 assign과 같다. 한 항목이 실패해도 나머지는 그대로 시작하고, 항목마다 index와 함께 job_id와 network(열린 도메인) 또는 error·message를 돌려준다. 받은 job_id들을 wait에 넣어 끝나는 순서대로 받는다. ${FLOW}`,
      inputSchema: z.object({
        items: z
          .array(z.object(assignItemShape))
          .min(1)
          .max(10)
          .describe("맡길 일 목록. 순서가 결과의 index가 된다"),
      }),
    },
    async ({ items }) =>
      run(async () => {
        const roles = items.some(usesRole) ? await loadRoles(rolesDir) : null;
        const results = await startAll(engine, items, roles);
        const started = results.filter((r) => "job_id" in r).length;
        return {
          started,
          failed: results.length - started,
          results,
          ...(await noticesField(notices)),
        };
      }),
  );

  server.registerTool(
    "assign_same",
    {
      title: "같은 일 여러 명에게 맡기기",
      description: `같은 지시를 일꾼 2~5명에게 동시에 맡긴다. 코드 리뷰처럼 여러 시각이 필요한 일에 쓴다. 공급자가 다른 일꾼을 섞을수록 서로 다른 시각을 얻는다. 지시문 끝에는 지적 목록 형식(findings 블록: 파일, 줄, 심각도, 내용) 안내가 자동으로 붙으므로 형식을 따로 적지 않는다. 한 일꾼이 시작에 실패해도 나머지는 그대로 시작하고, results에 index와 함께 job_id와 network(열린 도메인) 또는 error·message를 돌려준다. network는 모든 일꾼에 같은 값이 들어간다. 흐름: assign_same → 돌려받은 job_ids를 그대로 gather에 넣는다 → still_running이 남아 있으면 같은 job_ids로 gather를 다시 부른다. ${FLOW}`,
      inputSchema: z.object({
        prompt: z.string().min(1).describe("모든 일꾼에게 줄 같은 지시문"),
        cwd: z
          .string()
          .min(1)
          .describe("모든 일꾼이 작업할 폴더의 절대 경로 (하루의 Windows PC 기준)"),
        workers: z
          .array(sameWorkerSchema)
          .min(2)
          .max(5)
          .describe(
            "일꾼 목록. 항목마다 role과 provider 중 하나만 넣는다. 순서가 결과의 index가 된다",
          ),
        title: title.describe("작업을 구분할 짧은 제목. 모든 일꾼에 같은 제목이 붙는다"),
        network: networkInput,
      }),
    },
    async ({ prompt, cwd, workers, title, network }) =>
      run(async () => {
        const fullPrompt = `${prompt}\n\n${FINDINGS_INSTRUCTION}`;
        const items = workers.map((worker) => ({
          ...worker,
          prompt: fullPrompt,
          cwd,
          ...(title !== undefined ? { title } : {}),
          ...(network !== undefined ? { network } : {}),
        }));
        const roles = items.some(usesRole) ? await loadRoles(rolesDir) : null;
        const results = await startAll(engine, items, roles);
        const jobIds = results.flatMap((r) => ("job_id" in r ? [r.job_id] : []));
        return {
          started: jobIds.length,
          failed: results.length - jobIds.length,
          job_ids: jobIds,
          results,
          ...(await noticesField(notices)),
        };
      }),
  );
};

type StartOutcome =
  | { index: number; job_id: string; role?: string; network: NetworkGrant }
  | { index: number; error: string; message: string };

/** 여러 일을 동시에 시작한다. 한 항목의 실패가 나머지를 막지 않게 항목마다 오류를 따로 담는다. */
function startAll(
  engine: Engine,
  items: readonly AssignItem[],
  roles: RoleSet | null,
): Promise<StartOutcome[]> {
  return Promise.all(
    items.map(async (item, index): Promise<StartOutcome> => {
      try {
        const startInput = toStartInput(item, roles);
        const { jobId } = await engine.start(startInput);
        return {
          index,
          job_id: jobId,
          ...(item.role !== undefined ? { role: item.role } : {}),
          network: startInput.network,
        };
      } catch (error) {
        return { index, ...errorPayload(error) };
      }
    }),
  );
}
