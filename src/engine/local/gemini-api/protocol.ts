// Interactions API의 요청과 응답 모양. 드라이버는 이 파일만 보고 API 형식을 안다.
import type { TokenUsage } from "../../types.js";

export const API_BASE = "https://generativelanguage.googleapis.com/v1beta/interactions";
export const DEFAULT_MODEL = "gemini-4-hydrogen";
export const THINKING_LEVELS = ["minimal", "low", "medium", "high"] as const;
/** Gemini 2.5 이후 한 요청에 넣을 수 있는 영상 수 */
export const MAX_VIDEOS = 10;

export interface Interaction {
  id?: string;
  status?: string;
  steps?: { type?: string; content?: { type?: string; text?: string }[] }[];
  usage?: Record<string, number | undefined>;
  errors?: { code?: string; message?: string }[];
}

export interface CreateRequest {
  model: string;
  prompt: string;
  videos: string[];
  previousId: string | null;
  systemPrompt: string | null;
  thinking: string | null;
}

export function buildBody(request: CreateRequest): Record<string, unknown> {
  return {
    model: request.model,
    input: [
      { type: "text", text: request.prompt },
      // agentic은 긴 영상의 화면을 보지 않고 답한 적이 있어(실측) 영상 전체를 1초마다 넣는 static을 쓴다.
      ...request.videos.map((uri) => ({ type: "video", uri, processing: "static" })),
    ],
    background: true,
    store: true,
    ...(request.previousId !== null && { previous_interaction_id: request.previousId }),
    ...(request.systemPrompt !== null && { system_instruction: request.systemPrompt }),
    ...(request.thinking !== null && { generation_config: { thinking_level: request.thinking } }),
  };
}

export function outputText(interaction: Interaction): string {
  const parts: string[] = [];
  for (const step of interaction.steps ?? []) {
    if (step.type !== "model_output") continue;
    for (const item of step.content ?? []) {
      if (item.type === "text" && typeof item.text === "string" && item.text !== "")
        parts.push(item.text);
    }
  }
  return parts.join("\n\n");
}

export function errorMessages(interaction: Interaction): string {
  return (interaction.errors ?? [])
    .map((error) => error.message)
    .filter((message): message is string => typeof message === "string" && message !== "")
    .join(" ");
}

/** 모델이 붐벼서 잠깐 받지 못한 것. 영상이나 질문 탓이 아니다 */
export function isBusy(interaction: Interaction): boolean {
  return (interaction.errors ?? []).some((error) => error.code === "UNAVAILABLE");
}

export const USAGE_KEY = "gemini_api_usage";

export function usageLine(interaction: Interaction): string | null {
  return interaction.usage ? JSON.stringify({ [USAGE_KEY]: interaction.usage }) : null;
}

export function readUsage(line: string): TokenUsage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const usage = (parsed as Record<string, unknown>)[USAGE_KEY];
  if (typeof usage !== "object" || usage === null) return null;
  const count = (name: string) => {
    const value = (usage as Record<string, unknown>)[name];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };
  const cached = count("total_cached_tokens");
  return {
    // 영상에서 불러온 프레임과 자막은 입력으로 센다.
    input: Math.max(0, count("total_input_tokens") - cached) + count("total_tool_use_tokens"),
    cacheRead: cached,
    cacheWrite: 0,
    output: count("total_output_tokens") + count("total_thought_tokens"),
  };
}
