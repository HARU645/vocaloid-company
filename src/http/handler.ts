// 원격 연결용 HTTP 처리. 모든 요청은 다른 무엇보다 먼저 Access 검증을 거친다.
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import type { Engine } from "../engine/types.js";
import { createServer, type ServerOptions } from "../mcp/server.js";
import { ACCESS_HEADER, type AccessVerifier } from "./access.js";

export const MCP_PATH = "/mcp";

export interface HttpHandlerOptions {
  engine: Engine;
  verify: AccessVerifier;
  publicHostname: string;
  serverOptions?: ServerOptions;
  log?: (message: string) => void;
}

export type FetchHandler = (request: Request) => Promise<Response>;

export function createHttpHandler(options: HttpHandlerOptions): FetchHandler {
  const { engine, verify, publicHostname, serverOptions, log = () => {} } = options;
  // 요청마다 서버를 새로 만든다. 작업 상태는 엔진(Paseo)에 있어 서버에 남길 것이 없다.
  const mcp = createMcpHandler(() => createServer(engine, serverOptions), {
    onerror: (error) => log(`MCP 오류: ${error.message}`),
  });
  const origins = [publicHostname, "chatgpt.com", "claude.ai"];

  return async (request) => {
    try {
      await verify(request.headers.get(ACCESS_HEADER));
    } catch (error) {
      // 이유는 로그에만 남긴다. 토큰 내용은 남기지 않는다.
      log(`인증 거부: ${error instanceof Error ? error.message : "알 수 없는 오류"}`);
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const rejected =
      hostHeaderValidationResponse(request, [publicHostname]) ??
      originValidationResponse(request, origins);
    if (rejected) return rejected;
    if (new URL(request.url).pathname !== MCP_PATH) {
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    return mcp.fetch(request);
  };
}
