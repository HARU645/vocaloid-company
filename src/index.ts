// 라이브러리로 쓸 때의 진입점. 실행 진입점은 main.ts.
export const PACKAGE_NAME = "vocaloid-company";
export * from "./engine/types.js";
export { createServer } from "./mcp/server.js";
