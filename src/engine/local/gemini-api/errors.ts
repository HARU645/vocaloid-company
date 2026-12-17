// Gemini API 오류를 한곳에서 분류한다. 다시 만들지와 안내 문구가 이 파일에서 정해진다.
// 한도 오류는 HTTP 429로도, 실패한 interaction의 errors로도 온다(2026-12-17 실측). 둘을 같은 표로 다룬다.
import type { Interaction } from "./protocol.js";

export type FailureKind =
  | "minute_limit"
  | "daily_limit"
  | "token_limit"
  | "busy"
  | "transient"
  | "key"
  | "not_found"
  | "bad_request"
  | "too_long";

/** 종류마다 새 interaction을 다시 만들 수 있는 횟수. 턴 전체 상한(MAX_RECREATIONS)이 먼저 걸릴 수 있다 */
export const RETRY_LIMIT: Record<FailureKind, number> = {
  minute_limit: 3,
  busy: 3,
  token_limit: 1,
  transient: 1,
  daily_limit: 0,
  key: 0,
  not_found: 0,
  bad_request: 0,
  too_long: 0,
};

export interface Failure {
  kind: FailureKind;
  /** HTTP 오류면 상태 코드, 실패한 interaction이나 네트워크 오류면 null */
  httpStatus: number | null;
  /** 실패한 interaction의 status */
  interactionStatus: string | null;
  /** API가 준 문구. 키는 가렸다 */
  apiMessage: string;
  /** 서버가 권하는 대기 시간 */
  retryDelayMs: number | null;
  network: boolean;
  /** events.jsonl에 남길 원문 */
  raw: unknown;
}

const RAW_LIMIT = 2_000;

export function fromHttp(status: number, body: string): Failure {
  const parsed = parseJson(body) as {
    error?: { message?: unknown; status?: unknown; details?: unknown };
  } | null;
  const error = parsed?.error;
  const message = typeof error?.message === "string" ? error.message : body.slice(0, 300);
  const signals = [error?.status, JSON.stringify(error?.details ?? "")].join(" ");
  return {
    kind: kindOf(status, `${message} ${signals}`),
    httpStatus: status,
    interactionStatus: null,
    apiMessage: message.slice(0, 500),
    retryDelayMs: retryInfo(error?.details) ?? retryHint(message),
    network: false,
    raw: parsed ?? body.slice(0, RAW_LIMIT),
  };
}

export function fromNetwork(message: string): Failure {
  return {
    kind: "transient",
    httpStatus: null,
    interactionStatus: null,
    apiMessage: message.slice(0, 300),
    retryDelayMs: null,
    network: true,
    raw: message.slice(0, RAW_LIMIT),
  };
}

export function fromInteraction(interaction: Interaction): Failure {
  const errors = interaction.errors ?? [];
  const message = errors
    .map((e) => e.message)
    .filter((m): m is string => typeof m === "string" && m !== "")
    .join(" ");
  const codes = errors.map((e) => e.code ?? "").join(" ");
  return {
    kind: kindOf(null, `${message} ${codes}`),
    httpStatus: null,
    interactionStatus: interaction.status ?? null,
    apiMessage: message.slice(0, 500),
    retryDelayMs: retryHint(message),
    network: false,
    raw: { status: interaction.status ?? null, errors },
  };
}

export function tooLong(minutes: number): Failure {
  return {
    kind: "too_long",
    httpStatus: null,
    interactionStatus: "in_progress",
    apiMessage: "",
    retryDelayMs: null,
    network: false,
    raw: { reason: `in_progress for ${minutes} minutes` },
  };
}

/** 응답에 작업 ID가 없었던 것. 한 번 다시 만들어 볼 만한 일시 오류로 본다 */
export function missingId(): Failure {
  return { ...fromNetwork("응답에 작업 ID가 없습니다"), network: false };
}

function kindOf(status: number | null, text: string): FailureKind {
  if (status === 401 || status === 403) return "key";
  if (status === 404) return "not_found";
  if (status === 429 || /RESOURCE_EXHAUSTED|rate limit|quota/i.test(text)) {
    if (/per ?day|PerDay|daily/i.test(text)) return "daily_limit";
    if (/token/i.test(text)) return "token_limit";
    return "minute_limit";
  }
  if (status === 503 || /UNAVAILABLE|overloaded|high demand/i.test(text)) return "busy";
  if ((status !== null && status >= 500) || /INTERNAL|problem processing your request/i.test(text))
    return "transient";
  // 모르는 오류는 다시 해도 같을 수 있어 한도를 쓰지 않도록 재시도하지 않는다.
  return "bad_request";
}

/** google.rpc.RetryInfo의 retryDelay("37s", "1.5s") */
function retryInfo(details: unknown): number | null {
  if (!Array.isArray(details)) return null;
  for (const detail of details) {
    const delay = (detail as { retryDelay?: unknown } | null)?.retryDelay;
    if (typeof delay !== "string") continue;
    const seconds = /^(\d+(?:\.\d+)?)s$/.exec(delay.trim());
    if (seconds) return Math.round(Number(seconds[1]) * 1000);
  }
  return null;
}

/** "Please retry in 37.5s." 같은 문구 */
function retryHint(message: string): number | null {
  const match = /retry in (\d+(?:\.\d+)?)\s*s/i.exec(message);
  return match ? Math.round(Number(match[1]) * 1000) : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export interface DescribeContext {
  /** 자동으로 다시 만든 횟수 */
  retries: number;
  keyHint: string;
  now: Date;
}

/** 원인 한 문장과 다음 할 일 한 문장. 지휘자가 실제로 할 수 있는 일만 안내한다 */
export function describeFailure(failure: Failure, context: DescribeContext): string {
  const code = failure.httpStatus !== null ? ` (${failure.httpStatus})` : "";
  const said = failure.apiMessage ? ` API 메시지: ${failure.apiMessage}` : "";
  const tried =
    context.retries > 0 ? ` 자동으로 ${context.retries}번 다시 만들었지만 모두 실패했습니다.` : "";
  switch (failure.kind) {
    case "minute_limit":
      return `Gemini API 무료 등급의 분당 요청 한도에 걸렸습니다${code}.${said}${tried} 몇 분 뒤 같은 작업에 steer로 다시 시키면 원래 요청으로 새로 만듭니다.`;
    case "daily_limit":
      return `Gemini API 무료 등급의 하루 요청 한도를 다 썼습니다${code}.${said} 한도는 ${formatKst(nextDailyReset(context.now))}에 초기화되니 그 뒤에 같은 작업에 steer로 다시 시키세요.`;
    case "token_limit":
      return `영상이 무료 등급의 분당 토큰 한도에 비해 길어 처리하지 못했습니다${code}.${said}${tried} 짧은 영상으로 나눠 맡기거나, 말 위주 영상이면 자막을 구해 다른 일꾼에게 맡기세요.`;
    case "busy":
      return `Gemini 모델이 붐벼 요청을 받지 못했습니다${code}.${said}${tried} 잠시 뒤 steer로 다시 시키거나 다른 무료 model로 맡기세요.`;
    case "transient":
      return failure.network
        ? `Gemini API에 연결하지 못했습니다: ${failure.apiMessage}.${tried} 인터넷 연결을 확인하고 steer로 다시 시키세요.`
        : `Gemini API에서 일시적인 오류가 났습니다${code}.${said}${tried} steer로 다시 시키고, 반복되면 하루에게 알리세요.`;
    case "key":
      return `Gemini API가 키를 거절했습니다${code}.${said} 옛 standard 키는 2026년 9월부터 거절되므로 새 키로 바꾸세요. ${context.keyHint}`;
    case "not_found":
      return `Gemini API에서 찾지 못했습니다${code}.${said} model 이름이 맞는지 확인하세요.`;
    case "too_long":
      return "Gemini API 작업이 45분 안에 끝나지 않아 중단했습니다. 긴 영상은 나눠 맡기고, 한도에 걸렸을 수 있으니 몇 분 뒤 steer로 다시 시키세요.";
    case "bad_request": {
      const what =
        failure.httpStatus !== null
          ? `Gemini API가 요청을 거절했습니다${code}.`
          : `Gemini API 작업이 ${failure.interactionStatus ?? "알 수 없는 상태"}로 끝났습니다.`;
      // 영상 안내는 API가 영상 문제라고 말할 때만 붙인다. 원인과 무관한 안내는 지휘자를 헛돌게 한다.
      const next = /video|youtube|private|unlisted/i.test(failure.apiMessage)
        ? "비공개나 일부 공개 영상은 볼 수 없으니 영상 주소와 공개 여부를 확인하세요."
        : "API 메시지를 보고 지시나 model을 고쳐 새로 맡기세요.";
      return `${what}${said} ${next}`;
    }
  }
}

/** 하루 한도는 태평양 시간 자정에 초기화된다(AI Studio 문서). */
export function nextDailyReset(now: Date): Date {
  const zone = "America/Los_Angeles";
  const offset = offsetMinutes(zone, now);
  const local = new Date(now.getTime() + offset * 60_000);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1);
  // 그날 밤 서머타임이 바뀌면 자정의 시차가 지금과 다르다.
  return new Date(midnight - offsetMinutes(zone, new Date(midnight - offset * 60_000)) * 60_000);
}

function offsetMinutes(timeZone: string, date: Date): number {
  const name =
    new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
      .formatToParts(date)
      .find((part) => part.type === "timeZoneName")?.value ?? "GMT";
  const match = /GMT([+-])(\d{2}):?(\d{2})?/.exec(name);
  if (!match) return 0;
  return (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3] ?? 0));
}

function formatKst(date: Date): string {
  const text = new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
  return `한국 시간 ${text}`;
}
