// Interactions API를 부른다. 키는 헤더로만 보내고 오류 원문에도 남기지 않는다.
import { type Failure, fromHttp, fromNetwork } from "./errors.js";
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

/** 분류된 API 오류. 드라이버가 다시 만들지와 안내 문구를 정한다 */
export class ApiFailure extends Error {
  constructor(readonly failure: Failure) {
    super(failure.apiMessage);
  }
}

/** 기다리는 중의 GET만 다시 부른다. 만드는 POST는 드라이버가 한도를 보며 다시 만든다. */
const GET_RETRIES = 3;
const RETRY_DELAY_MS = 2_000;

export class InteractionsClient {
  constructor(
    private readonly key: string,
    private readonly fetchFn: typeof fetch,
    private readonly sleep: Sleep,
    /** 받은 HTTP 상태마다 부른다. 진단 정보를 채운다 */
    private readonly onStatus: (status: number) => void,
  ) {}

  create(body: Record<string, unknown>): Promise<Interaction> {
    return this.call("POST", API_BASE, body);
  }

  async get(id: string, signal: AbortSignal): Promise<Interaction> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.call("GET", `${API_BASE}/${encodeURIComponent(id)}`);
      } catch (error) {
        const kind = error instanceof ApiFailure ? error.failure.kind : null;
        const passing = kind === "transient" || kind === "busy";
        if (!passing || attempt >= GET_RETRIES || signal.aborted) throw error;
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
      throw new ApiFailure(
        fromNetwork(this.hide(error instanceof Error ? error.message : String(error))),
      );
    });
    this.onStatus(response.status);
    const text = this.hide(await response.text());
    if (!response.ok) throw new ApiFailure(fromHttp(response.status, text));
    try {
      return JSON.parse(text) as Interaction;
    } catch {
      throw new ApiFailure({
        ...fromHttp(response.status, text),
        kind: "transient",
        apiMessage: "읽을 수 없는 응답",
      });
    }
  }

  private hide(text: string): string {
    return text.split(this.key).join("***");
  }
}
