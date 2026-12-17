import {
  CLIENT_INFO_META_KEY,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod";

export const CLAUDE_WAIT_MAX_SECONDS = 200;

export function waitMaxSecondsFor(
  clientName: string | undefined,
  defaultMaxSeconds: number,
): number {
  return /claude|anthropic/i.test(clientName ?? "") ? CLAUDE_WAIT_MAX_SECONDS : defaultMaxSeconds;
}

// SDK 2.5.0의 RequestMetaEnvelope 타입은 빈 객체라서 실제 키와 이름을 확인한다.
const envelope = z.object({ [CLIENT_INFO_META_KEY]: z.object({ name: z.string() }) });

export function clientNameFromRequest(ctx: ServerContext, server: McpServer): string | undefined {
  const parsed = envelope.safeParse(ctx.mcpReq.envelope);
  return parsed.data?.[CLIENT_INFO_META_KEY]?.name ?? server.server.getClientVersion()?.name;
}
