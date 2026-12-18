// MCP 서버 조립. 도구는 tools/ 아래에 하는 일별로 나눠 둔다. 엔진 인터페이스만 알고, 어떤 실행기가 뒤에 있는지는 모른다.
import { McpServer } from "@modelcontextprotocol/server";
import { resolveCompanyHome } from "../engine/local/job-store.js";
import type { Engine } from "../engine/types.js";
import { createGitRunner } from "../git/run-git.js";
import { SnapshotStore } from "../git/snapshots.js";
import { NoticeStore } from "../notices.js";
import { RecordBook } from "../records/book.js";
import { resolveRolesDir } from "../roles/roles.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { registerApproveTools } from "./tools/approve.js";
import { registerAssignTools } from "./tools/assign.js";
import type { ToolContext } from "./tools/context.js";
import { registerGitTools } from "./tools/git.js";
import { registerJobTools } from "./tools/job.js";
import { registerRecordTools } from "./tools/records.js";
import { registerRoleTools } from "./tools/roles.js";
import { registerUpdateTools } from "./tools/updates.js";
import { registerUsageTools } from "./tools/usage.js";
import { registerWaitTools } from "./tools/wait.js";
import { DEFAULT_WAIT_POLL_MS, realClock, resolveWaitMaxSeconds, type WaitClock } from "./wait.js";

export const SERVER_NAME = "vocaloid-company";
export const SERVER_VERSION = "0.9.0";

export interface ServerOptions {
  /** 역할 파일 폴더. 생략하면 VOCALOID_ROLES_DIR, 그것도 없으면 홈 폴더의 .vocaloid-company/roles */
  rolesDir?: string;
  /** 지정하면 모든 앱의 wait와 gather에 같은 상한(초)을 쓴다 */
  waitMaxSeconds?: number;
  waitPollMs?: number;
  /** 테스트에서 시간을 가짜로 흘리기 위한 자리 */
  clock?: WaitClock;
  /** snapshot, 빈 훅 폴더, 업데이트 알림을 둘 곳. 생략하면 VOCALOID_HOME, 그것도 없으면 홈 폴더의 .vocaloid-company */
  companyHome?: string;
  /** push에 허용할 방식. 생략하면 https와 ssh */
  pushProtocols?: readonly string[];
}

export function createServer(engine: Engine, options: ServerOptions = {}): McpServer {
  const companyHome = options.companyHome ?? resolveCompanyHome();
  const context: ToolContext = {
    engine,
    rolesDir: options.rolesDir ?? resolveRolesDir(),
    waitMaxSeconds: resolveWaitMaxSeconds(),
    waitMaxOverride: options.waitMaxSeconds,
    waitPollMs: options.waitPollMs ?? DEFAULT_WAIT_POLL_MS,
    clock: options.clock ?? realClock,
    git: createGitRunner({
      companyHome,
      ...(options.pushProtocols !== undefined ? { protocols: options.pushProtocols } : {}),
    }),
    snapshots: new SnapshotStore(companyHome),
    notices: new NoticeStore(companyHome),
    records: new RecordBook(companyHome),
  };
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  for (const register of [
    registerRoleTools,
    registerAssignTools,
    registerWaitTools,
    registerUpdateTools,
    registerUsageTools,
    registerJobTools,
    registerApproveTools,
    registerGitTools,
    registerRecordTools,
  ]) {
    register(server, context);
  }
  return server;
}
