// SDK가 준 메시지를 모아 진행 상황, 고친 파일, 결과로 바꾸고 입력을 언제 닫을지 정한다. 프로세스를 모르는 순수한 기록이다.
import type { SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Progress } from "../../types.js";

import { TurnTiming } from "./turn-timing.js";

export { BACKGROUND_SHELL_MS, FOLLOW_UP_MS, UNCONFIRMED_MS } from "./turn-timing.js";

export type ClaudeResult = { ok: true; text: string } | { ok: false; error: string; text?: string };

export class TurnEvents {
  conversationId: string | null = null;
  progress: Progress = { lastTool: null, toolCalls: 0, lastActivityAt: null };
  readonly edited = new Set<string>();

  private main: ClaudeResult | null = null;
  private readonly followUps: string[] = [];
  private readonly timing = new TurnTiming();
  private assistantError = "";
  private readonly pending = new Map<string, "sent" | "tool_result" | "inferred">();
  private hasUuids = false;

  constructor(readonly now: () => string = () => new Date().toISOString()) {}

  sent(uuid: string): void {
    this.pending.set(uuid, "sent");
  }

  accept(message: SDKMessage): void {
    const now = this.now();
    this.timing.accept(message, Date.parse(now));
    this.progress = { ...this.progress, lastActivityAt: now };
    if (message.type === "assistant" || message.type === "result") {
      const uuids =
        message.user_message_uuids ??
        (message.user_message_uuid ? [message.user_message_uuid] : undefined);
      if (uuids) {
        this.hasUuids = true;
        for (const uuid of uuids) this.pending.delete(uuid);
      }
    }
    switch (message.type) {
      case "system":
        if (message.subtype === "init") {
          this.conversationId = message.session_id;
        }
        break;
      case "assistant":
        if (message.parent_tool_use_id === null) {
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
        if (
          result &&
          typeof result === "object" &&
          "notebook_path" in result &&
          typeof result.notebook_path === "string" &&
          !("error" in result && result.error)
        )
          this.edited.add(result.notebook_path);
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
        const result = readResult(message, this.assistantError);
        this.assistantError = "";
        if (message.origin?.kind !== "task-notification") {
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
    if (!this.main) return null;
    return this.timing.quietMs(Date.parse(this.now()), this.unconfirmed().length > 0);
  }

  waitMs(): number | null {
    if (!this.main || this.timing.running) return null;
    return this.quietMs() ?? this.timing.idleMs(Date.parse(this.now()));
  }

  get expired(): string | null {
    return this.main ? this.timing.expired(Date.parse(this.now())) : null;
  }

  unconfirmed(): string[] {
    // 뒤늦게 UUID가 오면 도구 결과로 추정했던 확인도 취소한다.
    return [...this.pending]
      .filter(([, state]) => this.hasUuids || state !== "inferred")
      .map(([uuid]) => uuid);
  }

  finish(failure: string, stopped = true): ClaudeResult {
    if (!this.main) return failed(failure || "Claude가 답변 없이 종료되었습니다");
    if (!this.main.ok) return this.main;
    const parts = [this.main.text];
    if (this.followUps.length)
      parts.push(`[백그라운드 작업이 끝난 뒤]\n${this.followUps.join("\n\n")}`);
    if (this.timing.running)
      return {
        ok: false,
        text: parts.join("\n\n"),
        error: `새 턴의 답변을 받기 전에 Claude가 종료되었습니다. ${failure || "작업 상태를 확인하고 이어서 지시하세요."}`,
      };
    const notice = stopped ? this.expired : null;
    if (notice) parts.push(notice);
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
