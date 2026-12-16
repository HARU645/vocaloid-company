// 도구 응답 모양과 오류 변환. 모든 도구가 같은 형식으로 답하게 한다.
import { EngineError } from "../engine/types.js";
import type { NoticeStore } from "../notices.js";

export type ToolErrorCode =
  | "invalid_input"
  | "invalid_network"
  | "role_not_found"
  | "role_invalid"
  | "confirmation_required"
  | "not_a_repository"
  | "unsafe_repository"
  | "snapshot_changed"
  | "git_failed";

/** 엔진까지 가지 않고 서버 층에서 거절한 요청. message에는 원인과 다음 할 일을 한 문장씩 담는다. */
export class ToolError extends Error {
  readonly code: ToolErrorCode;

  constructor(code: ToolErrorCode, message: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

export type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export function errorPayload(error: unknown): { error: string; message: string } {
  if (error instanceof EngineError || error instanceof ToolError) {
    return { error: error.code, message: error.message };
  }
  return {
    error: "internal_error",
    message: `서버 내부 오류가 났습니다: ${error instanceof Error ? error.message : String(error)}. 같은 요청을 한 번 더 보내고, 반복되면 하루에게 알리세요.`,
  };
}

export async function run(fn: () => Promise<Record<string, unknown>>): Promise<ToolResult> {
  try {
    const data = await fn();
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    };
  } catch (error) {
    const payload = errorPayload(error);
    return {
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
      isError: true,
    };
  }
}

/** 알릴 것이 있을 때만 응답에 붙인다. */
export async function noticesField(store: NoticeStore): Promise<{ notices?: string[] }> {
  const notices = await store.list();
  return notices.length > 0 ? { notices } : {};
}
