// 라이브러리로 쓸 때의 진입점. 실행 진입점은 main.ts.
export const PACKAGE_NAME = "vocaloid-company";
export * from "./engine/types.js";
export { createServer, type ServerOptions } from "./mcp/server.js";
export { resolveWaitMaxSeconds, type WaitClock } from "./mcp/wait.js";
export {
  type InvalidRoleFile,
  loadRoles,
  parseRoleFile,
  type Role,
  type RoleSet,
  resolveRolesDir,
} from "./roles/roles.js";
