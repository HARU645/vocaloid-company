#!/usr/bin/env node
// 웹·폰용 HTTP MCP 서버 진입점. 127.0.0.1에서만 받고, 바깥 요청은 Cloudflare Tunnel이 넘겨준다.
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer as createNodeServer, type IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { paseoEngineFromEnv } from "./engine/paseo/from-env.js";
import { createAccessVerifier } from "./http/access.js";
import { loadHttpConfig } from "./http/config.js";
import { createHttpHandler } from "./http/handler.js";

// 창 없이 작업 스케줄러로 돌 때도 이유를 볼 수 있게 파일에도 남긴다.
const logDir = join(homedir(), ".vocaloid-company", "logs");
function log(message: string): void {
  const line = `${new Date().toISOString()} [vocaloid-company] ${message}\n`;
  process.stderr.write(line);
  try {
    mkdirSync(logDir, { recursive: true });
    appendFileSync(join(logDir, "http.log"), line);
  } catch {
    // 로그를 못 써도 서버는 계속 돈다.
  }
}

try {
  const config = await loadHttpConfig();
  const handler = createHttpHandler({
    engine: paseoEngineFromEnv(),
    verify: createAccessVerifier(config),
    publicHostname: config.public_hostname,
    log,
  });
  const nodeHandler = toNodeHandler({ fetch: handler });
  const server = createNodeServer(
    // 서버가 받은 요청에는 method와 url이 항상 있다. 타입만 선택으로 선언돼 있다.
    (req, res) => void nodeHandler(req as IncomingMessage & { method: string; url: string }, res),
  );
  server.on("error", (error: NodeJS.ErrnoException) => {
    log(
      error.code === "EADDRINUSE"
        ? `포트 ${config.port}를 다른 프로그램이 쓰고 있습니다. 이미 켠 서버가 있는지 확인하거나 설정의 port를 바꾸세요.`
        : `서버를 열지 못했습니다: ${error.message}`,
    );
    process.exitCode = 1;
  });
  server.listen(config.port, "127.0.0.1", () =>
    log(`http://127.0.0.1:${config.port}/mcp 에서 받는 중 (https://${config.public_hostname}/mcp)`),
  );
} catch (error) {
  log(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
