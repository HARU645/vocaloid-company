// MCP 도구 정의. 엔진 인터페이스만 알고, 어떤 실행기가 뒤에 있는지는 모른다.
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import {
  type Engine,
  EngineError,
  type EngineErrorCode,
  type NetworkGrant,
} from "../engine/types.js";
import { FINDINGS_INSTRUCTION } from "../review/findings.js";
import { loadRoles, type RoleSet, resolveRolesDir } from "../roles/roles.js";
import {
  type AssignItem,
  assignItemSchema,
  assignItemShape,
  networkInput,
  toStartInput,
  usesRole,
} from "./assign.js";
import { gatherFindings } from "./gather.js";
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
export const SERVER_VERSION = "0.6.0";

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
  "권장 흐름: roles로 역할을 고른다 → assign 또는 assign_many로 맡긴다 → wait로 기다린다(끝난 일이 나오면 남은 ID로 다시 wait) → 필요하면 result로 답변을 다시 읽는다. 코드 리뷰처럼 같은 일을 여러 명에게 맡길 때: assign_same으로 맡긴다 → 받은 job_ids로 gather를 부른다(still_running이 남아 있으면 같은 job_ids로 다시 gather).";

/** 앱이 연결할 때 한 번 읽는 서버 안내. ChatGPT는 앞 512자만으로 뜻이 통하게 쓰라고 안내한다. */
export const SERVER_INSTRUCTIONS = `하루의 Windows PC에서 도는 코딩 에이전트(Codex, Claude Code, Gemini)에게 일을 맡기는 서버다. PC의 파일·코드를 다루는 일, 여러 모델에게 함께 맡길 일, 오래 걸리는 일에 쓴다. PC가 필요 없는 짧은 일에는 쓰지 않는다. 순서: roles → assign 또는 assign_many → wait. 같은 리뷰를 여러 명에게 맡길 때는 assign_same → gather. wait와 gather는 한 번에 오래 기다리지 않으므로 still_running이 남으면 다시 부른다. needs_attention은 Codex나 Claude가 승인을 기다리는 일이고, 하루가 PC의 Paseo 앱에서 승인해야 진행된다.

맡기기 전에 작업 폴더(cwd)의 절대 경로를 모르면 하루에게 묻는다. 일꾼은 이 대화를 보지 못하므로 필요한 맥락을 prompt에 모두 적는다. 웹 읽기는 기본으로 꺼져 있고 network.domains로 작업마다 연다. 도메인을 연 claude는 셸 명령을 쓸 수 없으므로, 웹 조사와 명령 실행이 모두 필요하면 두 작업으로 나눈다. gemini(린)는 샌드박스 안에서 일해서 셸과 도메인을 함께 쓸 수 있고, Paseo 앱이 꺼져 있어도 된다. 린은 커밋하지 않는다. refusals나 답변에 거절된 요청이 있으면 하루에게 알리거나 나눠서 다시 맡긴다. 작업 ID는 다음 대화에서도 쓸 수 있으므로 일이 남은 채 답변을 끝낼 때는 ID를 함께 적는다.`;

const { role, provider, model, thinking, mode, title } = assignItemShape;
const sameWorkerSchema = z.object({ role, provider, model, thinking, mode });

const NETWORK_OUTPUT =
  "network.domains는 맡길 때 미리 열어 준 도메인이고(그 뒤 하루가 Paseo 앱에서 개별 승인한 접근은 들어가지 않음), 빈 배열은 미리 연 도메인 없음(claude는 이때 셸로 인터넷에 나갈 수 있고 그 접근은 기록되지 않음), null은 M4 이전 작업이라 기록 없음이다. refusals는 작업 폴더 밖이라 거절된 파일 요청이고(gemini만 기록, 나머지는 null), 셸 안에서 막힌 일은 답변에만 나온다.";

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
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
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
        return { started, failed: results.length - started, results };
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
        };
      }),
  );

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

  server.registerTool(
    "status",
    {
      title: "작업 상태",
      description: `맡긴 일 하나의 상태를 자세히 본다. state: running, needs_permission(일꾼이 권한 승인을 기다림), done, failed, cancelled. 끝나기를 기다릴 때는 이 도구를 반복해 부르지 말고 wait를 쓴다. progress는 마지막 도구, 도구 호출 수, 마지막 움직임 시각이고 gemini만 기록한다. ${NETWORK_OUTPUT}`,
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

  return server;
}

/** 찾은 일이 하나도 없고 엔진이 꺼진 탓이면 "없는 작업"이 아니라 그 이유를 알린다. */
function throwIfUnavailable(unavailable: readonly { error: string; message: string }[]): void {
  const first = unavailable[0];
  if (first) throw new EngineError(first.error as EngineErrorCode, first.message);
}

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

interface CheckedRoles {
  roles: RoleSet["roles"];
  invalid: RoleSet["invalid"];
  note: string | null;
}

/**
 * 역할의 공급자와 권한 모드를 엔진에 물어, 맡겨도 거절될 역할(위험 단계 모드, 없는 모드, 없는 공급자)을 invalid로 옮긴다.
 * 엔진이 꺼져 있어 확인하지 못한 역할은 목록에 남기고 그 사실을 알린다. 이때도 assign은 같은 검사를 거치므로 위험 단계 모드가 통과하지는 않는다.
 */
async function checkRoleModes(engine: Engine, set: RoleSet): Promise<CheckedRoles> {
  if (!set.dirExists) {
    return {
      roles: [],
      invalid: [],
      note: `역할 폴더 "${set.dir}"가 없습니다. 폴더를 만들고 저장소의 roles.example 안 파일을 복사해 넣으세요.`,
    };
  }
  type Checked = { reason: string | null; unchecked?: string };
  const cache = new Map<string, Promise<Checked>>();
  const check = (provider: string, mode: string | undefined): Promise<Checked> => {
    const key = JSON.stringify([provider, mode ?? null]);
    let pending = cache.get(key);
    if (!pending) {
      pending = engine
        .checkMode(provider, mode)
        .then((r): Checked => ({ reason: r.ok ? null : r.reason }))
        .catch((error: unknown): Checked => {
          const { message } = errorPayload(error);
          return error instanceof EngineError && error.code === "engine_unavailable"
            ? { reason: null, unchecked: message }
            : { reason: message };
        });
      cache.set(key, pending);
    }
    return pending;
  };

  const roles: RoleSet["roles"] = [];
  const invalid = [...set.invalid];
  const unchecked: string[] = [];
  let cause = "";
  const results = await Promise.all(set.roles.map((r) => check(r.provider, r.mode)));
  set.roles.forEach((role, i) => {
    const result = results[i];
    if (result?.reason != null) {
      const reason = `역할 파일 "${role.name}.md": ${result.reason}`;
      invalid.push({ file: `${role.name}.md`, reason });
      return;
    }
    roles.push(role);
    if (result?.unchecked !== undefined) {
      unchecked.push(role.name);
      cause = result.unchecked;
    }
  });
  invalid.sort((a, b) => a.file.localeCompare(b.file));
  if (unchecked.length > 0) {
    const note = `엔진에 연결하지 못해 역할(${unchecked.join(", ")})의 공급자와 권한 모드는 확인하지 못했습니다. ${cause}`;
    return { roles, invalid, note };
  }
  const note =
    roles.length === 0 && invalid.length === 0
      ? `역할 폴더 "${set.dir}"에 역할 파일(.md)이 없습니다. 저장소의 roles.example 안 파일을 복사해 넣으세요.`
      : null;
  return { roles, invalid, note };
}
