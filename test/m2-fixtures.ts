import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { onTestFinished } from "vitest";
import type { Engine } from "../src/engine/types.js";
import { createServer, type ServerOptions } from "../src/mcp/server.js";

export async function temporaryDir() {
  const dir = join(process.env.VOCALOID_TEST_TMP ?? tmpdir(), `m2-${randomUUID()}`);
  await mkdir(dir);
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function connectTools(engine: Engine, options: ServerOptions) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  // 실제 홈의 기록부를 읽지 않도록 회사 폴더를 따로 둔다.
  const companyHome = options.companyHome ?? (await temporaryDir());
  await createServer(engine, { ...options, companyHome }).connect(serverSide);
  const client = new Client({ name: "m2-test", version: "0.0.0" });
  onTestFinished(() => client.close());
  await client.connect(clientSide);
  return async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return {
      isError: result.isError === true,
      data: result.structuredContent as Record<string, unknown> | undefined,
    };
  };
}
