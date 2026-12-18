// agy에 넘기는 설정과 인수, agy 출력의 해석. 프로세스를 띄우지 않는 순수 함수만 둔다.
import * as z from "zod";
import type { Grants, Progress, Refusal, TokenUsage } from "../../types.js";
import { addStep, MESSAGE_CHARS, pickTarget, clip as shorten } from "../activity.js";
import { parseEvent } from "../driver.js";
import { AGENT_NAME } from "./worker-home.js";
import { CONFIG_DIRS } from "./workspace.js";

const count = z.int().nonnegative();
const usageEvent = z.object({
  event: z.literal("step_update"),
  step_update: z.object({
    usage: z.object({
      input_tokens: count,
      cache_read_tokens: count.default(0),
      output_tokens: count,
    }),
  }),
});

export function readUsage(line: string): TokenUsage | null {
  const event = usageEvent.safeParse(parseEvent(line)).data;
  if (!event) return null;
  const u = event.step_update.usage;
  return {
    input: u.input_tokens,
    cacheRead: u.cache_read_tokens,
    cacheWrite: 0,
    output: u.output_tokens,
  };
}

export const DEFAULT_MODEL = "gemini-4-neon-high";
const LEVEL = /-(low|medium|high|xhigh)$/;

/** agy의 모델 이름은 사고 수준으로 끝난다(gemini-4-neon-high). thinking을 주면 그 자리를 바꾼다. */
export function resolveModel(model: string | null, thinking: string | null): string {
  const name = model ?? DEFAULT_MODEL;
  if (thinking === null) return name;
  return LEVEL.test(name) ? name.replace(LEVEL, `-${thinking}`) : `${name}-${thinking}`;
}

/** agy 규칙은 절대 경로와 / 구분자를 쓴다. */
function rulePath(path: string): string {
  return path.replaceAll("\\", "/");
}

export function buildSettings(cwd: string, grants: Grants, protectedPaths: readonly string[]) {
  const allow = [
    ...grants.folders.flatMap((f) => [
      `read_file(${rulePath(f.path)})`,
      ...(f.access === "write" ? [`write_file(${rulePath(f.path)})`] : []),
    ]),
    ...grants.domains.map((domain) => `read_url(${domain})`),
  ];
  const deny = [...CONFIG_DIRS.map((name) => `${rulePath(cwd)}/${name}`), ...protectedPaths].map(
    (path) => `write_file(${rulePath(path)})`,
  );
  return {
    enableTerminalSandbox: true,
    toolPermission: "proceed-in-sandbox",
    permissions: { allow, deny },
  };
}

export function buildArgs(input: {
  model: string;
  settings: object;
  conversationId: string | null;
}): string[] {
  return [
    "--agent",
    AGENT_NAME,
    "--model",
    input.model,
    "--mode",
    "accept-edits",
    "--settings",
    JSON.stringify(input.settings),
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    ...(input.conversationId !== null ? ["--conversation", input.conversationId] : []),
  ];
}

/** 지시문은 stdin으로 보낸다. 명령줄 인수는 Windows 길이 제한(약 3만 2천 자)에 걸린다. */
export function promptLine(prompt: string, systemPrompt: string | null): string {
  const content = systemPrompt ? `${systemPrompt}\n\n---\n\n${prompt}` : prompt;
  return `${JSON.stringify({ event: "user", message: { content } })}\n`;
}

interface AgyEvent {
  event?: string;
  conversation_id?: string;
  step_update?: {
    conversation_id?: string;
    step_index?: number;
    state?: string;
    step_type?: string;
    tool_name?: string;
    tool_info?: { name?: string; parameters?: unknown };
    text_delta?: string;
  };
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    error?: unknown;
  };
}

const TARGET_KEYS = ["CommandLine", "Path", "AbsolutePath", "Url", "Query"] as const;

/** 출력을 한 줄씩 받아 진행 상황과 결과를 모은다. */
export class AgyOutput {
  conversationId: string | null = null;
  progress: Progress = {
    lastTool: null,
    toolCalls: 0,
    lastActivityAt: null,
    recent: [],
    message: null,
  };
  private result: NonNullable<AgyEvent["result"]> | null = null;
  private broken = 0;
  private readonly seenTools = new Set<number>();
  /** 지금 모으는 모델 글의 단계와 글. 상한보다 조금 더 모아 두면 줄이기에 충분하다 */
  private text = { step: -1, raw: "" };

  constructor(private readonly now: () => string = () => new Date().toISOString()) {}

  push(line: string): void {
    if (line.trim() === "") return;
    let event: AgyEvent;
    try {
      event = JSON.parse(line) as AgyEvent;
    } catch {
      this.broken++;
      return;
    }
    const step = event.step_update;
    this.conversationId ??=
      event.conversation_id ?? step?.conversation_id ?? event.result?.conversation_id ?? null;
    if (event.event === "result" && event.result) this.result = event.result;
    const at = this.now();
    const progress = { ...this.progress, lastActivityAt: at };
    if (step?.step_type === "tool") {
      progress.lastTool = step.tool_name ?? progress.lastTool;
      // 도구 호출 하나가 ACTIVE와 DONE으로 여러 번 나온다.
      const first = step.step_index === undefined || !this.seenTools.has(step.step_index);
      if (step.step_index !== undefined) this.seenTools.add(step.step_index);
      progress.toolCalls = this.seenTools.size;
      if (first)
        progress.recent = addStep(progress.recent, {
          tool: step.tool_name ?? step.tool_info?.name ?? "tool",
          target: pickTarget(step.tool_info?.parameters, TARGET_KEYS),
          at,
        });
    }
    if (step?.step_type === "agent_response" && typeof step.text_delta === "string") {
      const index = step.step_index ?? this.text.step;
      if (index !== this.text.step) this.text = { step: index, raw: "" };
      if (this.text.raw.length <= MESSAGE_CHARS * 2) this.text.raw += step.text_delta;
      progress.message = shorten(this.text.raw, MESSAGE_CHARS);
    }
    this.progress = progress;
  }

  /** 종료 코드로 판정하지 않는다. 거절로 답변 없이 끝난 턴도 0으로 끝난다(실측). */
  finish(stderr: string): { ok: true; text: string } | { ok: false; error: string } {
    const detail = clip(stderr.trim());
    const tail = detail === "" ? "" : ` (agy: ${detail})`;
    if (this.result === null) {
      const cause = this.broken > 0 ? "agy의 출력을 읽지 못했습니다" : "agy가 결과 없이 끝났습니다";
      return {
        ok: false,
        error: `${cause}${tail}. 작업 폴더의 변경을 확인한 뒤 steer로 이어서 시키세요.`,
      };
    }
    if (this.result.status !== "SUCCESS") {
      const reason = this.result.error ?? this.result.status ?? "이유 없음";
      const text = typeof reason === "string" ? reason : JSON.stringify(reason);
      return {
        ok: false,
        error: `agy가 오류로 끝났습니다: ${clip(text)}${tail}. 모델 이름과 사용량 한도를 확인한 뒤 steer로 이어서 시키세요.`,
      };
    }
    const text = this.result.response?.trim() ?? "";
    if (text === "") {
      return {
        ok: false,
        error: `린이 답변 없이 끝났습니다${tail}. 작업 폴더의 변경을 확인한 뒤 steer로 이어서 시키세요.`,
      };
    }
    return { ok: true, text };
  }
}

function clip(text: string): string {
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

/** 훅이 남긴, 파일 도구로 고친 파일 목록. */
export function parseEdits(content: string): string[] {
  const edits = new Set<string>();
  for (const line of content.split("\n")) {
    if (line.trim() === "") continue;
    try {
      edits.add(JSON.parse(line) as string);
    } catch {
      // 쓰다 만 줄은 버린다.
    }
  }
  return [...edits];
}

/** 훅이 남긴 거절 기록. 같은 요청을 여러 번 했어도 하나로 본다. */
export function parseRefusals(content: string): Refusal[] {
  const refusals = new Map<string, Refusal>();
  for (const line of content.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const { kind, target } = JSON.parse(line) as Refusal;
      refusals.set(`${kind}\n${target}`, { kind, target });
    } catch {
      // 쓰다 만 줄은 버린다.
    }
  }
  return [...refusals.values()];
}
