// MCP 도구 정의. 엔진 인터페이스만 알고, 어떤 실행기가 뒤에 있는지는 모른다.
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { type Engine, EngineError } from "../engine/types.js";
import { loadRoles, type RoleSet, resolveRolesDir } from "../roles/roles.js";
import { assignItemSchema, assignItemShape, toStartInput, usesRole } from "./assign.js";
import { errorPayload, run } from "./tool-result.js";
import {
  clampWaitSeconds,
  DEFAULT_WAIT_POLL_MS,
  realClock,
  resolveWaitMaxSeconds,
  type WaitClock,
  waitForJobs,
} from "./wait.js";

export const SERVER_NAME = "vocaloid-company";
export const SERVER_VERSION = "0.2.0";

export interface ServerOptions {
  /** 역할 파일 폴더. 생략하면 VOCALOID_ROLES_DIR, 그것도 없으면 홈 폴더의 .vocaloid-company/roles */
  rolesDir?: string;
  /** wait 한 번의 상한(초). 생략하면 VOCALOID_WAIT_MAX_SECONDS, 그것도 없으면 45 */
  waitMaxSeconds?: number;
  waitPollMs?: number;
  /** 테스트에서 시간을 가짜로 흘리기 위한 자리 */
  clock?: WaitClock;
}

const FLOW =
  "권장 흐름: roles로 역할을 고른다 → assign 또는 assign_many로 맡긴다 → wait로 기다린다(끝난 일이 나오면 남은 ID로 다시 wait) → 필요하면 result로 답변을 다시 읽는다.";

const jobIdInput = z.object({
  job_id: z.string().min(1).describe("assign 또는 assign_many가 돌려준 작업 ID"),
});

export function createServer(engine: Engine, options: ServerOptions = {}): McpServer {
  const rolesDir = options.rolesDir ?? resolveRolesDir();
  const waitMaxSeconds = options.waitMaxSeconds ?? resolveWaitMaxSeconds();
  const waitPollMs = options.waitPollMs ?? DEFAULT_WAIT_POLL_MS;
  const clock = options.clock ?? realClock;

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.registerTool(
    "roles",
    {
      title: "역할 목록",
      description: `맡길 수 있는 역할을 보여 준다. 역할마다 공급자, 모델, 사고 수준, 권한 모드와 언제 쓰는지(when_to_use)가 있다. when_to_use를 읽고 일에 맞는 역할을 고른다. 형식이 잘못됐거나 쓸 수 없는 역할 파일은 invalid에 이유와 함께 따로 나온다. 역할 파일은 부를 때마다 새로 읽는다. ${FLOW}`,
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      run(async () => {
        const set = await loadRoles(rolesDir);
        const checked = await checkRoleModes(engine, set);
        return {
          dir: set.dir,
          roles: checked.roles.map((r) => ({
            name: r.name,
            provider: r.provider,
            model: r.model ?? null,
            thinking: r.thinking ?? null,
            mode: r.mode ?? null,
            when_to_use: r.whenToUse,
          })),
          invalid: checked.invalid,
          ...(checked.note !== null ? { message: checked.note } : {}),
        };
      }),
  );

  server.registerTool(
    "assign",
    {
      title: "일 맡기기",
      description: `PC의 코딩 에이전트(Codex, Claude Code, Gemini) 하나에게 일을 맡긴다. role(역할 이름)과 provider(공급자) 중 하나만 넣는다. 기다리지 않고 바로 작업 ID를 돌려준다. 여러 일을 한 번에 맡기려면 assign_many를 쓴다. ${FLOW}`,
      inputSchema: assignItemSchema,
    },
    async (input) =>
      run(async () => {
        const roles = usesRole(input) ? await loadRoles(rolesDir) : null;
        const { jobId } = await engine.start(toStartInput(input, roles));
        return {
          job_id: jobId,
          state: "running",
          ...(input.role !== undefined ? { role: input.role } : {}),
        };
      }),
  );

  server.registerTool(
    "assign_many",
    {
      title: "여러 일 한 번에 맡기기",
      description: `서로 다른 일 1~10개를 동시에 맡긴다. 항목 형식은 assign과 같다. 한 항목이 실패해도 나머지는 그대로 시작하고, 항목마다 index와 함께 job_id 또는 error·message를 돌려준다. 받은 job_id들을 wait에 넣어 끝나는 순서대로 받는다. ${FLOW}`,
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
        const results = await Promise.all(
          items.map(async (item, index) => {
            try {
              const { jobId } = await engine.start(toStartInput(item, roles));
              return {
                index,
                job_id: jobId,
                ...(item.role !== undefined ? { role: item.role } : {}),
              };
            } catch (error) {
              return { index, ...errorPayload(error) };
            }
          }),
        );
        const started = results.filter((r) => "job_id" in r).length;
        return { started, failed: results.length - started, results };
      }),
  );

  server.registerTool(
    "wait",
    {
      title: "끝날 때까지 기다리기",
      description: `맡긴 일 중 하나라도 끝나면(done, failed, cancelled) 바로 돌아온다. finished에는 끝난 일의 상태와 답변(text)·오류가 함께 들어 있어 result를 따로 부를 필요가 없다. needs_attention은 일꾼이 권한 승인을 기다리는 일이다. 이 일은 저절로 진행되지 않으므로 하루에게 Paseo 앱에서 승인해 달라고 하거나 cancel로 중단하고, 처리될 때까지 다음 wait의 job_ids에서 뺀다. still_running이 남아 있으면 그 ID로 wait를 다시 부른다. 한 번에 최대 ${waitMaxSeconds}초 기다리고, 그 안에 아무 일도 끝나지 않으면 timed_out이 true다. 이때는 같은 ID로 다시 부르면 된다. 모르는 작업 ID는 unknown에 따로 나온다.`,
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
          throw new EngineError(
            "job_not_found",
            `넣은 작업 ID를 하나도 찾지 못했습니다 (${outcome.unknown.map((u) => u.job_id).join(", ")}). assign 또는 assign_many가 돌려준 작업 ID를 그대로 넣었는지 확인하세요.`,
          );
        }
        return { ...outcome, timeout_seconds: timeoutSeconds };
      }),
  );

  server.registerTool(
    "status",
    {
      title: "작업 상태",
      description:
        "맡긴 일 하나의 상태를 자세히 본다. state: running, needs_permission(일꾼이 권한 승인을 기다림), done, failed, cancelled. 끝나기를 기다릴 때는 이 도구를 반복해 부르지 말고 wait를 쓴다.",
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
        };
      }),
  );

  server.registerTool(
    "result",
    {
      title: "작업 결과",
      description:
        "끝난 일의 마지막 답변을 받는다. 아직 진행 중이면 text 없이 state만 돌려준다. 기다리지 않는다. wait가 이미 답변을 돌려줬다면 다시 부를 필요가 없다.",
      inputSchema: jobIdInput,
      annotations: { readOnlyHint: true },
    },
    async ({ job_id }) =>
      run(async () => {
        const r = await engine.result(job_id);
        return { job_id: r.jobId, state: r.state, text: r.text, error: r.error };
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
      description: "진행 중인 일을 중단한다. 중단한 일의 state는 cancelled가 된다.",
      inputSchema: jobIdInput,
      annotations: { destructiveHint: true },
    },
    async ({ job_id }) =>
      run(async () => {
        await engine.cancel(job_id);
        return { job_id, state: "cancelled" };
      }),
  );

  return server;
}

interface CheckedRoles {
  roles: RoleSet["roles"];
  invalid: RoleSet["invalid"];
  note: string | null;
}

/**
 * 역할의 공급자와 권한 모드를 엔진에 물어, 맡겨도 거절될 역할(위험 단계 모드, 없는 모드, 없는 공급자)을 invalid로 옮긴다.
 * 엔진이 꺼져 있으면 검사를 건너뛰고 그 사실을 알린다. 이때도 assign은 같은 검사를 거치므로 위험 단계 모드가 통과하지는 않는다.
 */
async function checkRoleModes(engine: Engine, set: RoleSet): Promise<CheckedRoles> {
  if (!set.dirExists) {
    return {
      roles: [],
      invalid: [],
      note: `역할 폴더 "${set.dir}"가 없습니다. 폴더를 만들고 저장소의 roles.example 안 파일을 복사해 넣으세요.`,
    };
  }
  const cache = new Map<string, Promise<string | null>>();
  const check = (provider: string, mode: string | undefined): Promise<string | null> => {
    const key = JSON.stringify([provider, mode ?? null]);
    let pending = cache.get(key);
    if (!pending) {
      pending = engine
        .checkMode(provider, mode)
        .then((r) => (r.ok ? null : r.reason))
        .catch((error: unknown) => {
          if (error instanceof EngineError && error.code === "engine_unavailable") throw error;
          return errorPayload(error).message;
        });
      cache.set(key, pending);
    }
    return pending;
  };

  const roles: RoleSet["roles"] = [];
  const invalid = [...set.invalid];
  try {
    const reasons = await Promise.all(set.roles.map((r) => check(r.provider, r.mode)));
    set.roles.forEach((role, i) => {
      const reason = reasons[i];
      if (reason == null) roles.push(role);
      else
        invalid.push({ file: `${role.name}.md`, reason: `역할 파일 "${role.name}.md": ${reason}` });
    });
  } catch (error) {
    return {
      roles: set.roles,
      invalid,
      note: `엔진에 연결하지 못해 역할의 공급자와 권한 모드는 확인하지 못했습니다. ${errorPayload(error).message}`,
    };
  }
  invalid.sort((a, b) => a.file.localeCompare(b.file));
  const note =
    roles.length === 0 && invalid.length === 0
      ? `역할 폴더 "${set.dir}"에 역할 파일(.md)이 없습니다. 저장소의 roles.example 안 파일을 복사해 넣으세요.`
      : null;
  return { roles, invalid, note };
}
