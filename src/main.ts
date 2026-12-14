#!/usr/bin/env node
// stdio MCP 서버 진입점. stdout은 MCP 메시지 전용이라 로그는 stderr로만 쓴다.
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { DEFAULT_PASEO_URL, PaseoEngine } from "./engine/paseo/paseo-engine.js";
import { createServer } from "./mcp/server.js";

const engine = new PaseoEngine({
  url: process.env.PASEO_URL ?? DEFAULT_PASEO_URL,
  ...(process.env.PASEO_PASSWORD ? { password: process.env.PASEO_PASSWORD } : {}),
});

serveStdio(() => createServer(engine), {
  onerror: (error) => process.stderr.write(`[vocaloid-company] ${error.message}\n`),
});
