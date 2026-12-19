// 일을 맡기는 도구. 하나, 서로 다른 여러 일, 같은 일 여러 명.
import { randomUUID } from "node:crypto";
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
import { errorPayload, noticesField, run } from "../tool-result.js";
import type { RegisterTools } from "./context.js";

const { role, provider, model, thinking, mode, title } = assignItemShape;
const sameWorkerSchema = z.object({ role, provider, model, thinking, mode });

export const registerAssignTools: RegisterTools = (server, { engine, rolesDir, notices }) => {
  server.registerTool(
    "assign",
    {
      title: "일 맡기기",
      description:
        "한 일꾼에게 일을 맡긴다. role과 provider 중 하나만 넣는다. 바로 돌려받은 job_id로 wait를 부른다.",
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
      description:
        "서로 다른 일 1~10개를 동시에 맡긴다. 항목 형식은 assign과 같다. results에서 입력 순서(index)별로 job_id와 network 또는 오류(error, message)를 확인한다. 성공한 ID들을 wait에 함께 넣는다.",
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
      description:
        "같은 리뷰를 2~5명에게 동시에 맡긴다. 서버가 지시문 끝에 findings 형식을 붙인다. network는 모두에게 똑같이 적용된다. 일부만 시작해도 성공한 작업의 job_ids를 돌려준다. 이 목록을 그대로 gather에 넣는다.",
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
  // 함께 맡긴 일은 알림을 한 번에 받는다.
  const batch = items.length > 1 ? randomUUID() : undefined;
  return Promise.all(
    items.map(async (item, index): Promise<StartOutcome> => {
      try {
        const startInput = { ...toStartInput(item, roles), ...(batch ? { batch } : {}) };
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
