// MCP 서버 조립. 도구는 tools/ 아래에 하는 일별로 나눠 둔다. 엔진 인터페이스만 알고, 어떤 실행기가 뒤에 있는지는 모른다.
import { McpServer } from "@modelcontextprotocol/server";
import type { Engine } from "../engine/types.js";
import { resolveRolesDir } from "../roles/roles.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { registerAssignTools } from "./tools/assign.js";
import type { ToolContext } from "./tools/context.js";
import { registerJobTools } from "./tools/job.js";
import { registerRoleTools } from "./tools/roles.js";
import { registerWaitTools } from "./tools/wait.js";
import { DEFAULT_WAIT_POLL_MS, realClock, resolveWaitMaxSeconds, type WaitClock } from "./wait.js";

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

export function createServer(engine: Engine, options: ServerOptions = {}): McpServer {
  const context: ToolContext = {
    engine,
    rolesDir: options.rolesDir ?? resolveRolesDir(),
    waitMaxSeconds: options.waitMaxSeconds ?? resolveWaitMaxSeconds(),
    waitPollMs: options.waitPollMs ?? DEFAULT_WAIT_POLL_MS,
    clock: options.clock ?? realClock,
  };
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  for (const register of [
    registerRoleTools,
    registerAssignTools,
    registerWaitTools,
    registerJobTools,
  ]) {
    register(server, context);
  }
  return server;
}
