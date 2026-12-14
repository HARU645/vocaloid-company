// MCP 도구 정의. 엔진 인터페이스만 알고, 어떤 실행기가 뒤에 있는지는 모른다.
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { type Engine, EngineError } from "../engine/types.js";

export const SERVER_NAME = "vocaloid-company";
export const SERVER_VERSION = "0.1.0";

const jobIdInput = z.object({
  job_id: z.string().min(1).describe("assign이 돌려준 작업 ID"),
});

const assignInput = z.object({
  provider: z.string().min(1).describe('일꾼 공급자. 예: "codex", "claude", "antigravity"(Gemini)'),
  prompt: z.string().min(1).describe("일꾼에게 줄 지시문 전체"),
  cwd: z.string().min(1).describe("일꾼이 작업할 폴더의 절대 경로 (하루의 Windows PC 기준)"),
  model: z.string().min(1).optional().describe("모델 ID. 생략하면 공급자 기본 모델"),
  thinking: z.string().min(1).optional().describe('사고 수준. 예: "low", "medium", "high"'),
  mode: z
    .string()
    .min(1)
    .optional()
    .describe("권한 모드 ID. 생략하면 파일 수정은 되고 위험 단계는 아닌 모드를 고른다"),
  title: z.string().min(1).max(80).optional().describe("Paseo 앱에 보일 짧은 제목"),
});

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function ok(data: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function fail(error: unknown): ToolResult {
  const payload =
    error instanceof EngineError
      ? { error: error.code, message: error.message }
      : {
          error: "internal_error",
          message: `서버 내부 오류가 났습니다: ${error instanceof Error ? error.message : String(error)}. 같은 요청을 한 번 더 보내고, 반복되면 하루에게 알리세요.`,
        };
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: true,
  };
}

async function run(fn: () => Promise<Record<string, unknown>>): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (error) {
    return fail(error);
  }
}

export function createServer(engine: Engine): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.registerTool(
    "assign",
    {
      title: "일 맡기기",
      description:
        "PC의 코딩 에이전트(Codex, Claude Code, Gemini) 하나에게 일을 맡긴다. 기다리지 않고 바로 작업 ID를 돌려준다. 진행은 status, 답변은 result로 확인한다.",
      inputSchema: assignInput,
    },
    async (input) =>
      run(async () => {
        const { jobId } = await engine.start({
          provider: input.provider,
          prompt: input.prompt,
          cwd: input.cwd,
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.thinking !== undefined ? { thinking: input.thinking } : {}),
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
        });
        return { job_id: jobId, state: "running" };
      }),
  );

  server.registerTool(
    "status",
    {
      title: "작업 상태",
      description:
        "맡긴 일의 상태를 본다. state: running, needs_permission(일꾼이 권한 승인을 기다림), done, failed, cancelled.",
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
        "끝난 일의 마지막 답변을 받는다. 아직 진행 중이면 text 없이 state만 돌려준다. 기다리지 않는다.",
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
