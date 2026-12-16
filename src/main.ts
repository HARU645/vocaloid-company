#!/usr/bin/env node
// stdio MCP 서버 진입점. stdout은 MCP 메시지 전용이라 로그는 stderr로만 쓴다.
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { paseoEngineFromEnv } from "./engine/paseo/from-env.js";
import { createServer } from "./mcp/server.js";

const engine = paseoEngineFromEnv();

serveStdio(() => createServer(engine), {
  onerror: (error) => process.stderr.write(`[vocaloid-company] ${error.message}\n`),
});
