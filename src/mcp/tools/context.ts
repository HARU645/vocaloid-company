// 도구를 등록할 때 함께 넘기는 것.
import type { McpServer } from "@modelcontextprotocol/server";
import type { Engine } from "../../engine/types.js";
import type { WaitClock } from "../wait.js";

export interface ToolContext {
  engine: Engine;
  rolesDir: string;
  waitMaxSeconds: number;
  waitPollMs: number;
  clock: WaitClock;
}

export type RegisterTools = (server: McpServer, context: ToolContext) => void;
