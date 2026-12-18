// app-server의 알림을 모아 진행 상황, 고친 파일, 턴의 결과로 바꾼다. 프로세스를 모르는 순수한 기록이다.
import type { Progress } from "../../types.js";
import { addStep, clip, MESSAGE_CHARS, pickTarget, TARGET_CHARS } from "../activity.js";
import { changedFiles } from "./approvals.js";
import {
  agentMessage,
  type FileChange,
  fileChanges,
  itemEvent,
  type Turn,
  turnCompleted,
} from "./protocol.js";

export type TurnResult =
  { state: "done"; text: string } | { state: "interrupted" } | { state: "failed"; error: string };

const tools = new Set(["commandExecution", "fileChange", "webSearch", "imageView"]);

function failure(error: Turn["error"]): string {
  switch (error?.codexErrorInfo) {
    case "unauthorized":
      return "Codex 인증에 실패했습니다. 일꾼의 CODEX_HOME으로 다시 로그인한 뒤 같은 작업에 steer로 이어서 시키세요.";
    case "usageLimitExceeded":
    case "rateLimitExceeded":
      return "Codex 사용량 한도에 도달했습니다. 한도가 풀린 뒤 같은 작업에 steer로 이어서 시키세요.";
    case "modelNotFound":
      return "Codex에서 모델을 찾을 수 없습니다. 모델 이름을 확인하세요.";
    default:
      return `Codex 작업에 실패했습니다(${error?.message || "원인 불명"}). 오류를 확인한 뒤 다시 시도하세요.`;
  }
}

const strings = (list: unknown, key: string): string[] =>
  Array.isArray(list)
    ? list.flatMap((entry) => {
        const value = (entry as Record<string, unknown> | null)?.[key];
        return typeof value === "string" && value.trim() !== "" ? [value] : [];
      })
    : [];

const field = (item: Record<string, unknown>, key: string): string | null =>
  typeof item[key] === "string" ? clip(item[key], TARGET_CHARS) : null;

/** 무엇에 대한 호출인지. commandActions는 셸 포장(pwsh.exe -Command)을 벗긴 명령이다 */
function target(item: Record<string, unknown>): string | null {
  switch (item.type) {
    case "commandExecution": {
      const actions = strings(item.commandActions, "command");
      return actions.length > 0 ? clip(actions.join(" && "), TARGET_CHARS) : field(item, "command");
    }
    case "fileChange":
      return clip(strings(item.changes, "path").join(", "), TARGET_CHARS);
    case "imageView":
      return field(item, "path");
    case "webSearch":
      return field(item, "query");
    default: {
      // 항목 자체의 칸(type, id, status)은 인자가 아니다.
      const { type: _type, id: _id, status: _status, ...args } = item;
      return pickTarget(args, []);
    }
  }
}

export class TurnEvents {
  progress: Progress = {
    lastTool: null,
    toolCalls: 0,
    lastActivityAt: null,
    recent: [],
    message: null,
  };
  /** 성공한 fileChange의 절대 경로. 하위 에이전트가 고친 것도 들어간다 */
  readonly edited = new Set<string>();
  /** 우리 턴이 끝나면 채워진다 */
  completed: Turn | null = null;

  constructor(
    readonly threadId: string,
    readonly now: () => string = () => new Date().toISOString(),
  ) {}

  private readonly changes = new Map<string, FileChange[]>();
  private final: string | undefined;
  private fallback: string | undefined;

  accept(method: string, params: unknown): void {
    if (method === "turn/completed") {
      const event = turnCompleted.safeParse(params).data;
      if (event?.threadId === this.threadId) this.completed ??= event.turn;
      return;
    }
    if (method !== "item/started" && method !== "item/completed") return;
    const event = itemEvent.safeParse(params).data;
    if (!event) return;
    const { item } = event;
    const started = method === "item/started";
    const tool = started && (tools.has(item.type) || item.type.endsWith("ToolCall"));
    const at = this.now();
    this.progress = {
      ...this.progress,
      lastActivityAt: at,
      lastTool: tool ? item.type : this.progress.lastTool,
      toolCalls: this.progress.toolCalls + (tool ? 1 : 0),
      ...(tool && {
        recent: addStep(this.progress.recent, { tool: item.type, target: target(item), at }),
      }),
    };
    if (item.type === "fileChange") {
      const files = fileChanges.safeParse(item.changes).data;
      if (!files) return;
      if (started && typeof item.id === "string") this.changes.set(item.id, files);
      if (!started && item.status === "completed") {
        for (const file of changedFiles(files)) this.edited.add(file.path);
      }
    }
    if (!started && event.threadId === this.threadId && item.type === "agentMessage") {
      const msg = agentMessage.safeParse(item).data;
      if (msg?.phase === "final_answer") this.final = msg.text;
      if (msg && msg.phase == null) this.fallback = msg.text;
      if (msg && msg.phase !== "final_answer")
        this.progress = { ...this.progress, message: clip(msg.text, MESSAGE_CHARS) };
    }
  }

  filesOf(itemId: string): readonly FileChange[] {
    return this.changes.get(itemId) ?? [];
  }

  /** completed가 null이면 app-server가 도중에 끝난 것이다. stderr는 이유를 덧붙일 때만 쓴다. */
  finish(stderr: string): TurnResult {
    const turn = this.completed;
    if (!turn)
      return {
        state: "failed",
        error: `Codex가 턴을 마치기 전에 종료됐습니다${stderr ? `(${stderr})` : ""}. 다시 시도하세요.`,
      };
    if (turn.status === "interrupted") return { state: "interrupted" };
    if (turn.status !== "completed") return { state: "failed", error: failure(turn.error) };
    let summary: string | undefined;
    for (const item of turn.items) {
      const msg = agentMessage.safeParse(item).data;
      if (msg && msg.phase !== "commentary") summary = msg.text;
    }
    const text = this.final ?? summary ?? this.fallback;
    if (!text?.trim())
      return {
        state: "failed",
        error: "Codex의 최종 답변이 비어 있습니다. steer로 답변을 다시 요청하세요.",
      };
    return { state: "done", text };
  }
}
