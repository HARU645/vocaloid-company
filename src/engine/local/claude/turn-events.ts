// SDK가 준 메시지를 모아 진행 상황, 고친 파일, 결과로 바꾸고 입력을 언제 닫을지 정한다. 프로세스를 모르는 순수한 기록이다.
import type { SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Progress } from "../../types.js";

/** 백그라운드 작업이 끝난 직후 claude가 모델을 다시 부르는지 기다리는 시간. 실측은 7ms였다 */
export const FOLLOW_UP_MS = 3000;
/** 넘긴 지시가 새 턴으로 시작되는지 기다리는 시간. 실측은 4ms였다 */
export const UNCONFIRMED_MS = 10_000;
/** 답변 뒤에 남은 셸을 기다리는 상한. 개발 서버처럼 끝나지 않는 명령이 일을 붙잡지 않게 한다 */
export const BACKGROUND_SHELL_MS = 10 * 60_000;

export type ClaudeResult = { ok: true; text: string } | { ok: false; error: string };

export class TurnEvents {
  conversationId: string | null = null;
  progress: Progress = { lastTool: null, toolCalls: 0, lastActivityAt: null };
  readonly edited = new Set<string>();

  private main: ClaudeResult | null = null;
  private readonly followUps: string[] = [];
  private running = false;
  private lastResultAt = 0;
  private tasks: string[] = [];
  private justFinished = false;
  private assistantError = "";
  private readonly pending = new Map<string, "sent" | "tool_result" | "inferred">();
  private hasUuids = false;

  constructor(readonly now: () => string = () => new Date().toISOString()) {}

  sent(uuid: string): void {
    this.pending.set(uuid, "sent");
  }

  accept(message: SDKMessage): void {
    const now = this.now();
    this.progress = { ...this.progress, lastActivityAt: now };
    if (message.type === "assistant" || message.type === "result") {
      if (message.user_message_uuids) {
        this.hasUuids = true;
        for (const uuid of message.user_message_uuids) this.pending.delete(uuid);
      }
    }
    switch (message.type) {
      case "system":
        if (message.subtype === "init") {
          this.conversationId = message.session_id;
          this.running = true;
        } else if (message.subtype === "background_tasks_changed") {
          if (this.tasks.length && !message.tasks.length) this.justFinished = true;
          this.tasks = message.tasks.map((task) => task.task_type);
        }
        break;
      case "assistant":
        if (message.parent_tool_use_id === null) {
          this.running = true;
          this.assistantError = message.error ?? "";
          for (const [uuid, state] of this.pending) {
            if (state === "tool_result") this.pending.set(uuid, "inferred");
          }
        }
        for (const block of message.message.content) {
          if (block.type === "tool_use") {
            this.progress.lastTool = block.name;
            this.progress.toolCalls++;
          }
        }
        break;
      case "user": {
        const result = message.tool_use_result;
        if (
          result &&
          typeof result === "object" &&
          "filePath" in result &&
          typeof result.filePath === "string" &&
          "structuredPatch" in result
        )
          this.edited.add(result.filePath);
        const content = message.message?.content;
        if (
          message.parent_tool_use_id === null &&
          (result !== undefined ||
            (Array.isArray(content) && content.some((b) => b.type === "tool_result")))
        ) {
          for (const [uuid, state] of this.pending) {
            if (state === "sent") this.pending.set(uuid, "tool_result");
          }
        }
        break;
      }
      case "result": {
        this.running = false;
        this.lastResultAt = Date.parse(now);
        this.justFinished = false;
        const result = readResult(message, this.assistantError);
        this.assistantError = "";
        if (!message.origin) {
          this.main = result;
          this.followUps.length = 0;
        } else if (this.main) {
          this.followUps.push(result.ok ? result.text : result.error);
        }
        break;
      }
    }
  }

  quietMs(): number | null {
    if (!this.main || this.running || this.tasks.includes("local_agent")) return null;
    if (this.tasks.length)
      return Math.max(0, this.lastResultAt + BACKGROUND_SHELL_MS - Date.parse(this.now()));
    if (this.unconfirmed().length) return UNCONFIRMED_MS;
    return this.justFinished ? FOLLOW_UP_MS : 0;
  }

  get expiredShells(): number {
    return this.tasks.length && this.quietMs() === 0 ? this.tasks.length : 0;
  }

  unconfirmed(): string[] {
    // 뒤늦게 UUID가 오면 도구 결과로 추정했던 확인도 취소한다.
    return [...this.pending]
      .filter(([, state]) => this.hasUuids || state !== "inferred")
      .map(([uuid]) => uuid);
  }

  finish(failure: string): ClaudeResult {
    if (!this.main) return failed(failure || "Claude가 답변 없이 종료되었습니다");
    if (!this.main.ok) return this.main;
    const parts = [this.main.text];
    if (this.followUps.length)
      parts.push(`[백그라운드 작업이 끝난 뒤]\n${this.followUps.join("\n\n")}`);
    if (this.expiredShells)
      parts.push(`[끝나지 않은 백그라운드 명령 ${this.expiredShells}개를 껐습니다]`);
    return { ok: true, text: parts.join("\n\n") };
  }
}

function readResult(message: SDKResultMessage, assistantError: string): ClaudeResult {
  const text = "result" in message && typeof message.result === "string" ? message.result : "";
  if (!message.is_error && text.trim()) return { ok: true, text };
  const errors = "errors" in message ? message.errors.join("\n") : "";
  const status = "api_error_status" in message ? message.api_error_status : null;
  const error =
    "error" in message && typeof message.error === "string" ? message.error : assistantError;
  return failed(errors || text.trim() || "Claude의 답변이 비어 있습니다", error, status);
}

function failed(detail: string, code = "", status?: number | null): ClaudeResult {
  const cause = `${code} ${detail}`;
  if (
    status === 401 ||
    /authentication_failed|not logged in|no_credential|invalid api key/i.test(cause)
  )
    return {
      ok: false,
      error: "Claude 로그인에 실패했습니다. 일꾼 설정 폴더로 claude auth login을 실행하세요.",
    };
  if (status === 429 || /rate[_ -]?limit|usage[_ -]?limit|hit your limit/i.test(cause))
    return {
      ok: false,
      error: "Claude 사용량 한도에 도달했습니다. 한도가 갱신된 뒤 다시 맡기세요.",
    };
  if (status === 404 || code === "model_not_found")
    return { ok: false, error: "Claude 모델을 찾지 못했습니다. 모델 이름을 확인하세요." };
  return { ok: false, error: `${detail}. 원인을 확인하고 다시 맡기세요.` };
}
