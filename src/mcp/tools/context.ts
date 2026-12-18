// 도구를 등록할 때 함께 넘기는 것.
import type { McpServer } from "@modelcontextprotocol/server";
import type { Engine } from "../../engine/types.js";
import type { RunGit } from "../../git/run-git.js";
import type { SnapshotStore } from "../../git/snapshots.js";
import type { NoticeStore } from "../../notices.js";
import type { RecordBook } from "../../records/book.js";
import type { WaitClock } from "../wait.js";

export interface ToolContext {
  engine: Engine;
  rolesDir: string;
  waitMaxSeconds: number;
  waitMaxOverride: number | undefined;
  waitPollMs: number;
  clock: WaitClock;
  git: RunGit;
  snapshots: SnapshotStore;
  notices: NoticeStore;
  records: RecordBook;
}

export type RegisterTools = (server: McpServer, context: ToolContext) => void;
