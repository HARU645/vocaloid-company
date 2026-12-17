// Interactions API를 부른다. 키는 헤더로만 보내고 오류 문구에 남기지 않는다.
import { API_BASE, type Interaction } from "./protocol.js";

export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

export const sleepUnlessAborted: Sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** 기다리는 중의 GET만 다시 부른다. 만드는 POST를 다시 보내면 같은 일을 두 번 시켜 한도를 쓴다. */
const GET_RETRIES = 3;
const RETRY_DELAY_MS = 2_000;

export class InteractionsClient {
  constructor(
    private readonly key: string,
    private readonly fetchFn: typeof fetch,
    private readonly sleep: Sleep,
    private readonly keyHint: string,
  ) {}

  create(body: Record<string, unknown>): Promise<Interaction> {
    return this.call("POST", API_BASE, body);
  }

  async get(id: string, signal: AbortSignal): Promise<Interaction> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.call("GET", `${API_BASE}/${encodeURIComponent(id)}`);
      } catch (error) {
        const transient = !(error instanceof ApiError) || error.status >= 500;
        if (!transient || attempt >= GET_RETRIES || signal.aborted) throw error;
        await this.sleep(RETRY_DELAY_MS, signal);
      }
    }
  }

  async cancel(id: string): Promise<void> {
    await this.call("POST", `${API_BASE}/${encodeURIComponent(id)}/cancel`, {}).catch(
      () => undefined,
    );
  }

  private async call(method: string, url: string, body?: unknown): Promise<Interaction> {
    const response = await this.fetchFn(url, {
      method,
      headers: {
        "x-goog-api-key": this.key,
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    }).catch((error: unknown) => {
      throw new Error(
        `Gemini API에 연결하지 못했습니다: ${this.hide(error instanceof Error ? error.message : String(error))}. 인터넷 연결을 확인하고 steer로 다시 시키세요.`,
      );
    });
    const text = await response.text();
    if (!response.ok) throw new ApiError(this.httpError(response.status, text), response.status);
    try {
      return JSON.parse(text) as Interaction;
    } catch {
      throw new ApiError(
        `Gemini API가 읽을 수 없는 응답을 보냈습니다 (${response.status}). steer로 다시 시키고, 반복되면 하루에게 알리세요.`,
        response.status,
      );
    }
  }

  private httpError(status: number, body: string): string {
    const detail = this.hide(apiMessage(body));
    const said = detail ? ` API 메시지: ${detail}` : "";
    if (status === 429)
      return `Gemini API 무료 한도(하루 요청 수 또는 영상 8시간)를 넘었을 수 있습니다 (429).${said} 시간을 두고 다시 하거나 다른 model로 맡기세요.`;
    if (status === 401 || status === 403)
      return `Gemini API가 키를 거절했습니다 (${status}).${said} 옛 standard 키는 2026년 9월부터 거절되므로 새 키로 바꾸세요. ${this.keyHint}`;
    if (status === 404)
      return `Gemini API에서 찾지 못했습니다 (404).${said} model 이름이 맞는지 확인하세요.`;
    if (status === 400)
      return `Gemini API가 요청을 거절했습니다 (400).${said} 비공개나 일부 공개 영상은 볼 수 없으니 공개 영상인지 확인하세요.`;
    return `Gemini API에서 오류가 났습니다 (${status}).${said} steer로 다시 시키고, 반복되면 하루에게 알리세요.`;
  }

  private hide(text: string): string {
    return text.split(this.key).join("***");
  }
}

function apiMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === "string") return parsed.error.message.slice(0, 500);
  } catch {
    // JSON이 아니면 앞부분만 보여 준다.
  }
  return body.slice(0, 300);
}
