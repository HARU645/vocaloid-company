// M11 명세(docs/m11-spec.md) 기반 테스트: 유튜브 영상 분석 일꾼(gemini-api 드라이버).
// 구현을 보지 않고 명세만 보고 썼다. 진짜 API 대신 가짜 fetch와 대기 함수를 넣는다.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TurnInput } from "../src/engine/local/driver.js";
import { createDrivers } from "../src/engine/local/drivers.js";
import { GEMINI_API_PROVIDER, GeminiApiDriver } from "../src/engine/local/gemini-api/driver.js";
import { findYoutubeVideos } from "../src/engine/local/gemini-api/videos.js";
import type { JobRecord } from "../src/engine/local/job-store.js";
import type { Grants, Progress } from "../src/engine/types.js";
import { temporaryDir } from "./m2-fixtures.js";

const BASE = "https://generativelanguage.googleapis.com/v1beta/interactions";
const KEY = "AIzaTEST-secret-key-0123456789";
const ID = "v1_interaction_abc";
const KOREAN = /[가-힣]/;

function watch(id: string) {
  return `https://www.youtube.com/watch?v=${id}`;
}

// ---------- 가짜 API ----------

interface Recorded {
  method: string;
  url: string;
  headers: Headers;
  body: Record<string, unknown> | null;
}

type Step = (request: Recorded) => Response;

function json(status: number, body: unknown): Step {
  return () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
}

function networkError(): Step {
  return () => {
    throw new TypeError("fetch failed");
  };
}

function inProgress(): Step {
  return json(200, { id: ID, status: "in_progress" });
}

function completed(texts: string[], usage?: Record<string, number>): Step {
  return json(200, {
    id: ID,
    status: "completed",
    steps: [
      { type: "user_input", content: [{ type: "text", text: "사용자 질문은 답이 아니다" }] },
      { type: "thought", summary: [{ type: "text", text: "생각은 답이 아니다" }] },
      ...texts.map((text) => ({ type: "model_output", content: [{ type: "text", text }] })),
    ],
    ...(usage ? { usage } : {}),
  });
}

/**
 * 만드는 POST, 기다리는 GET, 끊는 POST를 나눠 응답한다.
 * GET 응답이 다 떨어지면 마지막 것을 되풀이한다.
 */
function fakeApi(script: { create: Step; polls?: Step[]; cancel?: Step }) {
  const requests: Recorded[] = [];
  const polls = script.polls ?? [inProgress()];
  let pollIndex = 0;
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    let rawBody: string | null = null;
    if (typeof init?.body === "string") rawBody = init.body;
    else if (input instanceof Request) rawBody = await input.text();
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
    const request: Recorded = { method, url, headers, body };
    requests.push(request);

    const path = new URL(url).pathname;
    if (method === "POST" && path.endsWith("/cancel")) {
      return (script.cancel ?? json(200, { id: ID, status: "cancelled" }))(request);
    }
    if (method === "POST") return script.create(request);
    const step = polls[Math.min(pollIndex, polls.length - 1)];
    pollIndex += 1;
    if (!step) throw new Error("테스트 각본에 GET 응답이 없다");
    return step(request);
  }) as typeof fetch;

  return {
    fetch: fetchFn,
    requests,
    creates: () =>
      requests.filter((r) => r.method === "POST" && !new URL(r.url).pathname.endsWith("/cancel")),
    gets: () => requests.filter((r) => r.method === "GET"),
    cancels: () =>
      requests.filter((r) => r.method === "POST" && new URL(r.url).pathname.endsWith("/cancel")),
  };
}

const immediateSleep = () => vi.fn(async (_ms: number, _signal: AbortSignal) => {});

function makeDriver(
  home: string,
  api: ReturnType<typeof fakeApi>,
  env: NodeJS.ProcessEnv = { GEMINI_API_KEY: KEY },
  sleep = immediateSleep(),
) {
  return { driver: new GeminiApiDriver(home, { fetch: api.fetch, sleep, env }), sleep };
}

/** M13부터 다시 만들기를 기다리므로, 기다린 만큼 시계가 가는 가짜 시계를 넣는다 */
function makeClockedDriver(home: string, api: ReturnType<typeof fakeApi>) {
  let t = Date.parse("2026-12-17T13:30:00.000Z");
  const sleep = vi.fn(async (ms: number, signal: AbortSignal) => {
    if (!signal.aborted) t += ms;
  });
  const driver = new GeminiApiDriver(home, {
    fetch: api.fetch,
    sleep,
    env: { GEMINI_API_KEY: KEY },
    now: () => t,
    random: () => 0.5,
  });
  return { driver, sleep };
}

// ---------- 턴 입력 ----------

function jobRecord(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "vc-00000000-0000-4000-8000-000000000011",
    provider: "gemini-api",
    model: null,
    thinking: null,
    mode: "api",
    cwd: "C:\\Users\\haru\\anything",
    systemPrompt: null,
    title: null,
    cliVersion: "v1beta",
    createdAt: "2026-12-17T00:00:00.000Z",
    grants: { folders: [], domains: [] },
    ...overrides,
  };
}

function turnInput(
  options: {
    prompt?: string;
    job?: Partial<JobRecord>;
    conversationId?: string | null;
    signal?: AbortSignal;
  } = {},
) {
  const raw: string[] = [];
  const progress: Progress[] = [];
  const conversations: string[] = [];
  const requestApproval = vi.fn(async () => ({ decision: "aborted" as const }));
  const onSteerable = vi.fn();
  const input: TurnInput = {
    job: jobRecord(options.job),
    prompt: options.prompt ?? `이 영상을 요약해 줘 ${watch("dQw4w9WgXcQ")}`,
    conversationId: options.conversationId ?? null,
    grants: { folders: [], domains: [] },
    signal: options.signal ?? new AbortController().signal,
    onProgress: (p) => progress.push(p),
    onConversation: (id) => conversations.push(id),
    onRaw: (line) => raw.push(line),
    requestApproval,
    onSteerable,
  };
  return { input, raw, progress, conversations, requestApproval, onSteerable };
}

function inputText(body: Record<string, unknown> | null): string {
  const input = body?.input;
  if (typeof input === "string") return input;
  if (!Array.isArray(input)) return "";
  return input
    .filter((item): item is { type: string; text: string } => item?.type === "text")
    .map((item) => item.text)
    .join("\n");
}

function inputVideos(body: Record<string, unknown> | null): unknown[] {
  const input = body?.input;
  if (!Array.isArray(input)) return [];
  return input.filter((item: { type?: string }) => item?.type === "video");
}

function usageLines(raw: string[]): unknown[] {
  return raw
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((event) => event !== null && "gemini_api_usage" in event)
    .map((event) => event?.gemini_api_usage);
}

// ---------- 유튜브 주소 찾기 ----------

describe("findYoutubeVideos", () => {
  const id = "dQw4w9WgXcQ";

  it.each([
    ["watch", `https://www.youtube.com/watch?v=${id}`],
    ["watch, 접두 없음", `https://youtube.com/watch?v=${id}`],
    ["watch, 뒤에 다른 매개변수", `https://www.youtube.com/watch?v=${id}&t=42s`],
    ["youtu.be", `https://youtu.be/${id}`],
    ["youtu.be, 매개변수", `https://youtu.be/${id}?si=abcdef`],
    ["shorts", `https://www.youtube.com/shorts/${id}`],
    ["live", `https://www.youtube.com/live/${id}`],
    ["m. 접두", `https://m.youtube.com/watch?v=${id}`],
    ["music. 접두", `https://music.youtube.com/watch?v=${id}`],
    ["m. shorts", `https://m.youtube.com/shorts/${id}`],
  ])("%s 모양을 알아보고 표준 주소로 바꾼다", (_name, url) => {
    expect(findYoutubeVideos(`이거 봐 ${url} 어때?`)).toEqual([watch(id)]);
  });

  it("ID에 -와 _가 들어가도 알아본다", () => {
    expect(findYoutubeVideos("https://youtu.be/a-b_c-d_e-f")).toEqual([watch("a-b_c-d_e-f")]);
  });

  it("찾은 순서대로 돌려주고 같은 ID는 한 번만 붙인다", () => {
    const text = [
      "https://youtu.be/BBBBBBBBBBB",
      "https://www.youtube.com/watch?v=AAAAAAAAAAA",
      "https://m.youtube.com/shorts/BBBBBBBBBBB",
      "https://youtube.com/live/CCCCCCCCCCC",
      "https://music.youtube.com/watch?v=AAAAAAAAAAA",
    ].join(" 그리고 ");
    expect(findYoutubeVideos(text)).toEqual([
      watch("BBBBBBBBBBB"),
      watch("AAAAAAAAAAA"),
      watch("CCCCCCCCCCC"),
    ]);
  });

  it("주소가 없으면 빈 배열이다", () => {
    expect(findYoutubeVideos("앞 영상에서 2분쯤 나온 장면을 다시 설명해 줘")).toEqual([]);
  });

  it.each([
    ["10자 ID", "https://youtu.be/dQw4w9WgXc"],
    ["12자 ID", "https://www.youtube.com/watch?v=dQw4w9WgXcQQ"],
    ["허용하지 않는 문자", "https://youtu.be/dQw4w9W%XcQ"],
    ["유튜브가 아닌 호스트", "https://vimeo.com/watch?v=dQw4w9WgXcQ"],
    ["유튜브를 흉내 낸 호스트", "https://notyoutube.com/watch?v=dQw4w9WgXcQ"],
    ["youtu.be를 흉내 낸 호스트", "https://youtu.be.evil.com/dQw4w9WgXcQ"],
  ])("%s는 붙이지 않는다", (_name, url) => {
    expect(findYoutubeVideos(`봐 ${url} 끝`)).toEqual([]);
  });
});

// ---------- 드라이버 모양과 검사 ----------

describe("GeminiApiDriver 기본 정보", () => {
  it("공급자 이름이 gemini-api이고 도는 중 지시를 받지 않는다", async () => {
    const home = await temporaryDir();
    const { driver } = makeDriver(home, fakeApi({ create: inProgress() }));
    expect(GEMINI_API_PROVIDER).toBe("gemini-api");
    expect(driver.provider).toBe("gemini-api");
    expect(driver.liveSteer).toBe(false);
  });

  it("드라이버 목록에 들어 있다", async () => {
    const home = await temporaryDir();
    expect(createDrivers(home).some((d) => d.provider === "gemini-api")).toBe(true);
  });

  it("mode는 api 하나다. 생략하면 api, 다른 값은 거절한다", async () => {
    const home = await temporaryDir();
    const { driver } = makeDriver(home, fakeApi({ create: inProgress() }));
    expect(driver.checkMode()).toEqual({ ok: true, mode: "api" });
    expect(driver.checkMode("api")).toEqual({ ok: true, mode: "api" });
    const rejected = driver.checkMode("workspace-write");
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.reason).toMatch(KOREAN);
  });

  it("작업 폴더 검사는 없는 폴더라도 늘 통과한다", async () => {
    const home = await temporaryDir();
    const { driver } = makeDriver(home, fakeApi({ create: inProgress() }));
    expect(await driver.checkWorkspace(join(home, "없는-폴더"))).toBeNull();
    expect(await driver.checkWorkspace("C:\\Windows\\System32")).toBeNull();
  });

  it("폴더나 도메인을 열면 거절하고, 아무것도 열지 않으면 통과한다", async () => {
    const home = await temporaryDir();
    const { driver } = makeDriver(home, fakeApi({ create: inProgress() }));
    const empty: Grants = { folders: [], domains: [] };
    expect(await driver.checkGrants(empty)).toBeNull();

    const folder = await driver.checkGrants({
      folders: [{ path: "C:\\Users\\haru\\notes", access: "read" }],
      domains: [],
    });
    expect(folder).toEqual(expect.stringMatching(KOREAN));

    const domain = await driver.checkGrants({ folders: [], domains: ["example.com"] });
    expect(domain).toEqual(expect.stringMatching(KOREAN));
  });
});

describe("GeminiApiDriver.check: API 키", () => {
  it("환경 변수에 키가 있으면 v1beta로 통과한다", async () => {
    const home = await temporaryDir();
    const { driver } = makeDriver(home, fakeApi({ create: inProgress() }));
    expect(await driver.check()).toEqual({ ok: true, version: "v1beta" });
  });

  it("환경 변수가 없으면 회사 폴더의 키 파일 첫 줄을 앞뒤 공백 없이 쓴다", async () => {
    const home = await temporaryDir();
    await writeFile(join(home, "gemini-api-key.txt"), "  file-key-123  \r\n두 번째 줄\r\n");
    const api = fakeApi({ create: inProgress(), polls: [completed(["답"])] });
    const { driver } = makeDriver(home, api, {});
    expect(await driver.check()).toEqual({ ok: true, version: "v1beta" });

    const outcome = await driver.runTurn(turnInput().input);
    expect(outcome.outcome).toBe("done");
    for (const request of api.requests) {
      expect(request.headers.get("x-goog-api-key")).toBe("file-key-123");
    }
  });

  it("환경 변수가 있으면 키 파일보다 먼저 쓴다", async () => {
    const home = await temporaryDir();
    await writeFile(join(home, "gemini-api-key.txt"), "file-key-123\n");
    const api = fakeApi({ create: inProgress(), polls: [completed(["답"])] });
    const { driver } = makeDriver(home, api, { GEMINI_API_KEY: KEY });
    await driver.runTurn(turnInput().input);
    expect(api.creates()[0]?.headers.get("x-goog-api-key")).toBe(KEY);
  });

  it("키가 어디에도 없으면 이유와 함께 실패한다", async () => {
    const home = await temporaryDir();
    const { driver } = makeDriver(home, fakeApi({ create: inProgress() }), {});
    const result = await driver.check();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(KOREAN);
      expect(result.reason).toContain("gemini-api-key.txt");
    }
  });
});

// ---------- 요청 ----------

describe("GeminiApiDriver.runTurn: 만드는 요청", () => {
  it("POST로 interaction을 만들고 키는 헤더로만 보낸다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({ create: inProgress(), polls: [completed(["요약"])] });
    const { driver } = makeDriver(home, api);
    await driver.runTurn(turnInput().input);

    const creates = api.creates();
    expect(creates).toHaveLength(1);
    const create = creates[0];
    expect(create?.url.split("?")[0]).toBe(BASE);
    expect(create?.headers.get("x-goog-api-key")).toBe(KEY);
    for (const request of api.requests) {
      expect(request.url).not.toContain(KEY);
      expect(request.headers.get("x-goog-api-key")).toBe(KEY);
    }
  });

  it("본문에 기본 모델, 글과 영상, background와 store를 담는다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({ create: inProgress(), polls: [completed(["비교"])] });
    const { driver } = makeDriver(home, api);
    const prompt = `두 영상을 비교해 줘 https://youtu.be/AAAAAAAAAAA 와 https://www.youtube.com/shorts/BBBBBBBBBBB`;
    await driver.runTurn(turnInput({ prompt }).input);

    const body = api.creates()[0]?.body ?? null;
    expect(body?.model).toBe("gemini-4-hydrogen");
    expect(body?.background).toBe(true);
    expect(body?.store).toBe(true);
    expect(inputText(body)).toContain("두 영상을 비교해 줘");
    expect(inputVideos(body)).toEqual([
      { type: "video", uri: watch("AAAAAAAAAAA"), processing: "static" },
      { type: "video", uri: watch("BBBBBBBBBBB"), processing: "static" },
    ]);
    expect(body).not.toHaveProperty("previous_interaction_id");
    expect(body).not.toHaveProperty("system_instruction");
    expect(JSON.stringify(body)).not.toContain("thinking_level");
  });

  it("주소가 없어도 글만으로 요청한다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({ create: inProgress(), polls: [completed(["답"])] });
    const { driver } = makeDriver(home, api);
    const outcome = await driver.runTurn(turnInput({ prompt: "글만 묻는 질문" }).input);
    expect(outcome.outcome).toBe("done");
    const body = api.creates()[0]?.body ?? null;
    expect(inputText(body)).toContain("글만 묻는 질문");
    expect(inputVideos(body)).toEqual([]);
  });

  it("지정한 모델, 역할 지시문, 생각 수준을 넘긴다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({ create: inProgress(), polls: [completed(["답"])] });
    const { driver } = makeDriver(home, api);
    await driver.runTurn(
      turnInput({
        job: { model: "gemini-3.8-pro", systemPrompt: "너는 영상 분석가다.", thinking: "high" },
      }).input,
    );
    const body = api.creates()[0]?.body ?? null;
    expect(body?.model).toBe("gemini-3.8-pro");
    expect(JSON.stringify(body?.system_instruction)).toContain("너는 영상 분석가다.");
    expect(body?.generation_config).toMatchObject({ thinking_level: "high" });
  });

  it.each(["minimal", "low", "medium", "high"])("thinking %s를 그대로 넘긴다", async (level) => {
    const home = await temporaryDir();
    const api = fakeApi({ create: inProgress(), polls: [completed(["답"])] });
    const { driver } = makeDriver(home, api);
    await driver.runTurn(turnInput({ job: { thinking: level } }).input);
    expect(api.creates()[0]?.body?.generation_config).toMatchObject({ thinking_level: level });
  });

  it("알 수 없는 thinking 값은 턴을 실패로 돌려준다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({ create: inProgress(), polls: [completed(["답"])] });
    const { driver } = makeDriver(home, api);
    const outcome = await driver.runTurn(turnInput({ job: { thinking: "xhigh" } }).input);
    expect(outcome.outcome).toBe("failed");
    expect(outcome.error).toMatch(KOREAN);
    expect(outcome.refusals).toEqual([]);
  });

  it("앞 대화가 있으면 previous_interaction_id로 잇는다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({ create: inProgress(), polls: [completed(["후속 답"])] });
    const { driver } = makeDriver(home, api);
    const outcome = await driver.runTurn(
      turnInput({ prompt: "3분쯤 장면을 더 자세히", conversationId: "v1_previous" }).input,
    );
    expect(outcome.outcome).toBe("done");
    const body = api.creates()[0]?.body ?? null;
    expect(body?.previous_interaction_id).toBe("v1_previous");
    expect(inputVideos(body)).toEqual([]);
  });

  it("영상이 10개를 넘으면 API를 부르지 않고 실패한다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({ create: inProgress(), polls: [completed(["답"])] });
    const { driver } = makeDriver(home, api);
    const ids = Array.from({ length: 11 }, (_, i) => `video${String(i).padStart(6, "0")}`);
    const prompt = `모두 비교해 줘 ${ids.map((id) => `https://youtu.be/${id}`).join(" ")}`;
    expect(findYoutubeVideos(prompt)).toHaveLength(11);

    const outcome = await driver.runTurn(turnInput({ prompt }).input);
    expect(outcome.outcome).toBe("failed");
    expect(outcome.error).toMatch(KOREAN);
    expect(api.requests).toHaveLength(0);
  });

  it("영상이 정확히 10개면 그대로 보낸다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({ create: inProgress(), polls: [completed(["답"])] });
    const { driver } = makeDriver(home, api);
    const ids = Array.from({ length: 10 }, (_, i) => `video${String(i).padStart(6, "0")}`);
    const prompt = `모두 비교해 줘 ${ids.map((id) => `https://youtu.be/${id}`).join(" ")}`;
    const outcome = await driver.runTurn(turnInput({ prompt }).input);
    expect(outcome.outcome).toBe("done");
    expect(inputVideos(api.creates()[0]?.body ?? null)).toHaveLength(10);
  });
});

// ---------- 기다리기와 결과 ----------

describe("GeminiApiDriver.runTurn: 기다리기와 결과", () => {
  it("in_progress가 끝날 때까지 GET으로 묻고, 모델 출력의 글을 빈 줄로 잇는다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({
      create: inProgress(),
      polls: [inProgress(), inProgress(), completed(["첫 문단", "둘째 문단"])],
    });
    const { driver, sleep } = makeDriver(home, api);
    const turn = turnInput();
    const outcome = await driver.runTurn(turn.input);

    expect(outcome).toMatchObject({
      outcome: "done",
      conversationId: ID,
      text: "첫 문단\n\n둘째 문단",
      error: null,
      refusals: [],
    });
    expect(outcome.edited ?? []).toEqual([]);
    expect(turn.conversations).toContain(ID);
    expect(api.gets()).toHaveLength(3);
    for (const get of api.gets()) {
      expect(get.url.split("?")[0]).toBe(`${BASE}/${ID}`);
    }
    expect(sleep).toHaveBeenCalledWith(5000, expect.anything());
    expect(turn.progress.some((p) => p.lastTool === "gemini-api")).toBe(true);
    expect(turn.requestApproval).not.toHaveBeenCalled();
    expect(turn.onSteerable).not.toHaveBeenCalled();
  });

  it("한 단계에 글이 여럿이면 글 조각만 순서대로 잇는다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({
      create: inProgress(),
      polls: [
        json(200, {
          id: ID,
          status: "completed",
          steps: [
            {
              type: "model_output",
              content: [
                { type: "text", text: "가" },
                { type: "image", uri: "https://example.com/a.png" },
                { type: "text", text: "나" },
              ],
            },
          ],
        }),
      ],
    });
    const { driver } = makeDriver(home, api);
    const outcome = await driver.runTurn(turnInput().input);
    expect(outcome.text).toBe("가\n\n나");
  });

  it("completed인데 글이 없으면 실패로 다룬다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({ create: inProgress(), polls: [completed([])] });
    const { driver } = makeDriver(home, api);
    const turn = turnInput();
    const outcome = await driver.runTurn(turn.input);
    expect(outcome.outcome).toBe("failed");
    expect(outcome.error).toMatch(KOREAN);
    expect(turn.conversations).toContain(ID);
  });

  it.each(["failed", "cancelled", "incomplete", "requires_action", "requires_continuation"])(
    "상태 %s는 실패이고 errors의 메시지를 함께 적는다",
    async (status) => {
      const home = await temporaryDir();
      const api = fakeApi({
        create: inProgress(),
        polls: [
          json(200, {
            id: ID,
            status,
            errors: [{ code: 13, message: "upstream exploded" }],
            usage: { total_input_tokens: 10, total_output_tokens: 1 },
          }),
        ],
      });
      const { driver } = makeDriver(home, api);
      const turn = turnInput();
      const outcome = await driver.runTurn(turn.input);
      expect(outcome.outcome).toBe("failed");
      expect(outcome.error).toContain("upstream exploded");
      expect(outcome.refusals).toEqual([]);
      expect(usageLines(turn.raw)).toEqual([{ total_input_tokens: 10, total_output_tokens: 1 }]);
    },
  );
});

// ---------- 중단 ----------

describe("GeminiApiDriver.runTurn: 중단", () => {
  it("signal이 끊기면 cancel을 한 번 보내고 cancelled로 끝낸다", async () => {
    const home = await temporaryDir();
    const controller = new AbortController();
    const api = fakeApi({
      create: inProgress(),
      polls: [
        (request) => {
          controller.abort();
          return inProgress()(request);
        },
      ],
    });
    const { driver } = makeDriver(home, api);
    const turn = turnInput({ signal: controller.signal });
    const outcome = await driver.runTurn(turn.input);

    expect(outcome.outcome).toBe("cancelled");
    // M13: 중단된 interaction의 ID는 이을 수 없으므로 돌려주지도 알리지도 않는다
    expect(outcome.conversationId).toBeNull();
    expect(turn.conversations).not.toContain(ID);
    const cancels = api.cancels();
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.url.split("?")[0]).toBe(`${BASE}/${ID}/cancel`);
    expect(cancels[0]?.headers.get("x-goog-api-key")).toBe(KEY);
  });

  it("cancel 요청이 실패해도 cancelled로 끝낸다", async () => {
    const home = await temporaryDir();
    const controller = new AbortController();
    const api = fakeApi({
      create: inProgress(),
      polls: [
        (request) => {
          controller.abort();
          return inProgress()(request);
        },
      ],
      cancel: json(500, { error: { code: 500, message: "internal" } }),
    });
    const { driver } = makeDriver(home, api);
    const outcome = await driver.runTurn(turnInput({ signal: controller.signal }).input);
    expect(outcome.outcome).toBe("cancelled");
    expect(api.cancels()).toHaveLength(1);
  });
});

// ---------- HTTP 오류와 다시 부르기 ----------

describe("GeminiApiDriver.runTurn: HTTP 오류", () => {
  // M13: 429는 분당 한도로 보고 다시 만든다(아래 따로 본다)
  it.each([401, 403, 400, 404])(
    "만드는 POST가 %i이면 다시 보내지 않고 한국어 안내로 실패한다",
    async (status) => {
      const home = await temporaryDir();
      const api = fakeApi({
        create: json(status, {
          error: { code: status, message: `api said ${status} for key ${KEY}`, status: "X" },
        }),
      });
      const { driver } = makeDriver(home, api);
      const turn = turnInput();
      const outcome = await driver.runTurn(turn.input);

      expect(outcome.outcome).toBe("failed");
      expect(outcome.error).toMatch(KOREAN);
      expect(outcome.error).not.toContain(KEY);
      for (const line of turn.raw) expect(line).not.toContain(KEY);
      expect(api.creates()).toHaveLength(1);
      expect(api.gets()).toHaveLength(0);
    },
  );

  it("만드는 POST가 계속 429이면 세 번 다시 만든 뒤 한국어 안내로 실패한다(M13)", async () => {
    const home = await temporaryDir();
    const api = fakeApi({
      create: json(429, {
        error: { code: 429, message: `api said 429 for key ${KEY}`, status: "X" },
      }),
    });
    const { driver } = makeClockedDriver(home, api);
    const turn = turnInput();
    const outcome = await driver.runTurn(turn.input);

    expect(outcome.outcome).toBe("failed");
    expect(outcome.error).toMatch(KOREAN);
    expect(outcome.error).not.toContain(KEY);
    for (const line of turn.raw) expect(line).not.toContain(KEY);
    expect(api.creates()).toHaveLength(4);
    expect(api.gets()).toHaveLength(0);
  });

  it("400이면 API의 오류 메시지를 붙인다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({
      create: json(400, {
        error: {
          code: 400,
          message: "Video is private or unavailable",
          status: "INVALID_ARGUMENT",
        },
      }),
    });
    const { driver } = makeDriver(home, api);
    const outcome = await driver.runTurn(turnInput().input);
    expect(outcome.outcome).toBe("failed");
    expect(outcome.error).toContain("Video is private or unavailable");
  });

  // M13: 만드는 POST도 오류 종류별 횟수만큼 다시 만든다. 503은 busy(3번), 네트워크 오류는 transient(1번)
  it.each([
    ["503", json(503, { error: { code: 503, message: "busy" } }), 4],
    ["네트워크 오류", networkError(), 2],
  ] as const)(
    "만드는 POST가 %s이면 정한 횟수만큼만 다시 만든다",
    async (_name, create, creates) => {
      const home = await temporaryDir();
      const api = fakeApi({ create });
      const { driver } = makeClockedDriver(home, api);
      const outcome = await driver.runTurn(turnInput().input);
      expect(outcome.outcome).toBe("failed");
      expect(outcome.error).not.toContain(KEY);
      expect(api.creates()).toHaveLength(creates);
    },
  );

  it("기다리는 GET의 500과 네트워크 오류는 세 번까지 다시 불러 잇는다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({
      create: inProgress(),
      polls: [
        json(500, { error: { code: 500, message: "internal" } }),
        networkError(),
        json(503, { error: { code: 503, message: "unavailable" } }),
        completed(["살아남은 답"]),
      ],
    });
    const { driver } = makeDriver(home, api);
    const outcome = await driver.runTurn(turnInput().input);
    expect(outcome.outcome).toBe("done");
    expect(outcome.text).toBe("살아남은 답");
    expect(api.creates()).toHaveLength(1);
    expect(api.gets()).toHaveLength(4);
  });

  // M13: GET을 세 번 다시 불러도 실패하면 cancel을 보내고 transient로 한 번 다시 만든다
  it("GET이 계속 500이면 cancel 뒤 한 번 다시 만들고, 그래도 안 되면 실패로 끝내고 키를 드러내지 않는다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({
      create: inProgress(),
      polls: [json(500, { error: { code: 500, message: "internal" } })],
    });
    const { driver } = makeClockedDriver(home, api);
    const turn = turnInput();
    const outcome = await driver.runTurn(turn.input);
    expect(outcome.outcome).toBe("failed");
    expect(outcome.error).toMatch(KOREAN);
    expect(outcome.error).not.toContain(KEY);
    for (const line of turn.raw) expect(line).not.toContain(KEY);
    expect(api.creates()).toHaveLength(2);
    expect(api.cancels()).toHaveLength(2);
    expect(api.gets().length).toBeGreaterThanOrEqual(4);
    expect(api.gets().length).toBeLessThanOrEqual(8);
    // 다시 만들기 전에 앞 interaction에 cancel을 보낸다
    const order = api.requests.map((r) =>
      r.method === "GET"
        ? "get"
        : new URL(r.url).pathname.endsWith("/cancel")
          ? "cancel"
          : "create",
    );
    expect(order.indexOf("cancel")).toBeLessThan(order.lastIndexOf("create"));
  });
});

// ---------- 사용량 ----------

describe("GeminiApiDriver 사용량", () => {
  const usage = {
    total_input_tokens: 1000,
    total_cached_tokens: 200,
    total_tool_use_tokens: 50,
    total_output_tokens: 300,
    total_thought_tokens: 100,
    total_tokens: 1450,
  };

  it("끝난 interaction의 usage를 한 줄로 남긴다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({ create: inProgress(), polls: [completed(["답"], usage)] });
    const { driver } = makeDriver(home, api);
    const turn = turnInput();
    await driver.runTurn(turn.input);
    expect(usageLines(turn.raw)).toEqual([usage]);
    for (const line of turn.raw) expect(line).not.toContain(KEY);
  });

  it("남긴 줄을 usageReader가 명세대로 셈한다", async () => {
    const home = await temporaryDir();
    const api = fakeApi({ create: inProgress(), polls: [completed(["답"], usage)] });
    const { driver } = makeDriver(home, api);
    const turn = turnInput();
    await driver.runTurn(turn.input);

    const read = driver.usageReader();
    const counted = turn.raw.map(read).filter((u) => u !== null);
    // M13: 만들기 요청 줄(gemini_api_request)도 요청 한 번으로 센다
    expect(counted).toHaveLength(2);
    expect(counted).toContainEqual({ input: 850, cacheRead: 200, cacheWrite: 0, output: 400 });
    expect(counted).toContainEqual({
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      requests: 1,
    });
  });

  it("usageReader는 없는 칸을 0으로 보고 다른 줄은 무시한다", async () => {
    const home = await temporaryDir();
    const { driver } = makeDriver(home, fakeApi({ create: inProgress() }));
    const read = driver.usageReader();
    expect(read(JSON.stringify({ gemini_api_usage: { total_input_tokens: 70 } }))).toEqual({
      input: 70,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
    expect(read(JSON.stringify({ gemini_api_usage: {} }))).toEqual({
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
    expect(read(JSON.stringify({ type: "result", usage: { input_tokens: 5 } }))).toBeNull();
    expect(read(JSON.stringify({ id: ID, status: "completed" }))).toBeNull();
    expect(read("깨진 줄 {")).toBeNull();
    expect(read("")).toBeNull();
  });
});
