// M13 명세(docs/m13-spec.md) 기반 테스트: gemini-api 한도 대응과 실패한 작업 복구.
// 구현을 보지 않고 명세만 보고 썼다. 가짜 fetch와 가짜 시계(now, sleep)를 넣어 기다림이 바로 끝난다.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { TurnInput } from "../src/engine/local/driver.js";
import { GeminiApiDriver } from "../src/engine/local/gemini-api/driver.js";
import type { JobRecord } from "../src/engine/local/job-store.js";
import type { Progress } from "../src/engine/types.js";
import { temporaryDir } from "./m2-fixtures.js";

const KEY = "AIzaTEST-secret-key-0123456789";
const MODEL = "gemini-4-hydrogen";
const KOREAN = /[가-힣]/;
const VIDEO_HINT = /공개/;
const JOB_A = "vc-00000000-0000-4000-8000-0000000000a1";
const JOB_B = "vc-00000000-0000-4000-8000-0000000000b2";
// 2026-12-17 22:30 KST, 태평양 시간 05:30
const T0 = Date.parse("2026-12-17T13:30:00.000Z");
const MIN = 60_000;

function watch(id: string) {
  return `https://www.youtube.com/watch?v=${id}`;
}

const ORIGINAL_PROMPT = `이 영상을 요약해 줘 ${watch("dQw4w9WgXcQ")}`;

// ---------- 가짜 시계 ----------

interface Clock {
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  sleeps: number[];
  onSleep: ((ms: number) => void) | null;
}

function fakeClock(start = T0): Clock {
  let t = start;
  const clock: Clock = {
    now: () => t,
    sleeps: [],
    onSleep: null,
    sleep: async (ms, signal) => {
      clock.sleeps.push(ms);
      clock.onSleep?.(ms);
      if (!signal.aborted) t += ms;
      // 다른 작업과 테스트가 끼어들 수 있게 한 번 양보한다
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
  return clock;
}

// ---------- 가짜 API ----------

type Reply = Response | Promise<Response>;
type Poll = (id: string) => Reply;

interface Recorded {
  kind: "create" | "get" | "cancel";
  url: string;
  id: string | null;
  at: number;
  headers: Headers;
  body: Record<string, unknown> | null;
}

/** 만드는 POST 한 번의 결과. interaction을 만들면 polls로 GET에 답하고, 아니면 reply를 그대로 준다 */
type CreateStep = { polls: Poll[] } | { reply: () => Reply };

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const running: Poll = (id) => respond(200, { id, status: "in_progress" });

function done(texts: string[] = ["답"], usage?: Record<string, number>): Poll {
  return (id) =>
    respond(200, {
      id,
      status: "completed",
      steps: texts.map((text) => ({ type: "model_output", content: [{ type: "text", text }] })),
      ...(usage ? { usage } : {}),
    });
}

function failed(errors: { code?: string | number; message: string }[]): Poll {
  return (id) => respond(200, { id, status: "failed", errors });
}

function httpError(status: number, error: Record<string, unknown>): CreateStep {
  return { reply: () => respond(status, { error: { code: status, ...error } }) };
}

function networkError(): CreateStep {
  return {
    reply: () => {
      throw new TypeError("fetch failed");
    },
  };
}

const ok = (...polls: Poll[]): CreateStep => ({ polls });

/**
 * 만드는 POST마다 creates를 차례로 쓴다. 다 떨어지면 마지막 것을 되풀이한다.
 * 만든 interaction의 ID는 v1_int_1, v1_int_2 …이다. GET 응답도 다 떨어지면 마지막 것을 되풀이한다.
 */
function fakeApi(clock: Clock, creates: CreateStep[], log: string[] = []) {
  const requests: Recorded[] = [];
  const polls = new Map<string, { steps: Poll[]; index: number }>();
  let made = 0;
  let createIndex = 0;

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
    const path = new URL(url).pathname;

    if (method === "POST" && path.endsWith("/cancel")) {
      const id = path.split("/").at(-2) ?? null;
      requests.push({ kind: "cancel", url, id, at: clock.now(), headers, body });
      log.push(`cancel ${id}`);
      return respond(200, { id, status: "cancelled" });
    }
    if (method === "POST") {
      const step = creates[Math.min(createIndex, creates.length - 1)];
      createIndex += 1;
      if (!step) throw new Error("테스트 각본에 만드는 응답이 없다");
      if ("reply" in step) {
        requests.push({ kind: "create", url, id: null, at: clock.now(), headers, body });
        log.push("create error");
        return step.reply();
      }
      made += 1;
      const id = `v1_int_${made}`;
      polls.set(id, { steps: step.polls, index: 0 });
      requests.push({ kind: "create", url, id, at: clock.now(), headers, body });
      log.push(`create ${id}`);
      return respond(200, { id, status: "in_progress" });
    }
    const id = path.split("/").at(-1) ?? "";
    requests.push({ kind: "get", url, id, at: clock.now(), headers, body });
    const entry = polls.get(id);
    if (!entry) return respond(404, { error: { code: 404, message: "no such interaction" } });
    const step = entry.steps[Math.min(entry.index, entry.steps.length - 1)];
    entry.index += 1;
    if (!step) throw new Error("테스트 각본에 GET 응답이 없다");
    const response = await step(id);
    log.push(`get ${id} ${response.status}`);
    return response;
  }) as typeof fetch;

  return {
    fetch: fetchFn,
    requests,
    creates: () => requests.filter((r) => r.kind === "create"),
    gets: (id?: string) => requests.filter((r) => r.kind === "get" && (!id || r.id === id)),
    cancels: () => requests.filter((r) => r.kind === "cancel"),
  };
}

function makeDriver(
  home: string,
  api: ReturnType<typeof fakeApi>,
  clock: Clock,
  random: () => number = () => 0.5,
) {
  return new GeminiApiDriver(home, {
    fetch: api.fetch,
    sleep: clock.sleep,
    env: { GEMINI_API_KEY: KEY },
    now: clock.now,
    random,
  });
}

// ---------- 턴 입력 ----------

function jobRecord(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: JOB_A,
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
  const input: TurnInput = {
    job: jobRecord(options.job),
    prompt: options.prompt ?? ORIGINAL_PROMPT,
    conversationId: options.conversationId ?? null,
    grants: { folders: [], domains: [] },
    signal: options.signal ?? new AbortController().signal,
    onProgress: (p) => progress.push({ ...p }),
    onConversation: (id) => conversations.push(id),
    onRaw: (line) => raw.push(line),
    requestApproval: vi.fn(async () => ({ decision: "aborted" as const })),
    onSteerable: vi.fn(),
  };
  return { input, raw, progress, conversations };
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

function events(raw: string[], name: string): Record<string, unknown>[] {
  return raw
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((event): event is Record<string, unknown> => event !== null && name in event)
    .map((event) => event[name] as Record<string, unknown>);
}

function last<T>(items: T[]): T | undefined {
  return items[items.length - 1];
}

function pendingFile(home: string, jobId = JOB_A) {
  return join(home, "gemini-api", "pending", `${jobId}.json`);
}

function cooldownFile(home: string, model = MODEL) {
  return join(home, "gemini-api", "cooldown", `${model}.json`);
}

async function waitUntil(check: () => boolean) {
  await vi.waitFor(
    () => {
      if (!check()) throw new Error("아직");
    },
    { timeout: 3000, interval: 5 },
  );
}

/** 문이 열린 뒤에 답하는 GET 응답 */
function whenOpen(g: { opened: Promise<void> }, poll: Poll): Poll {
  return async (id) => {
    await g.opened;
    return poll(id);
  };
}

/** 열기 전까지 끝나지 않는 GET 응답에 쓰는 문 */
function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  onTestFinished(() => open());
  return { open, opened };
}

const MINUTE_LIMIT_MESSAGE =
  "Rate limit exceeded for gemini-4-hydrogen: 5 requests per minute. Please try again later.";

// ---------- (1) 실패한 interaction을 다시 만든다 ----------

describe("M13 다시 만들기: 실패한 interaction", () => {
  it("분당 한도로 failed가 되면 앞 interaction이 끝난 뒤 같은 본문으로 새로 만들어 성공한다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const log: string[] = [];
    const api = fakeApi(
      clock,
      [
        ok(running, failed([{ code: "RESOURCE_EXHAUSTED", message: MINUTE_LIMIT_MESSAGE }])),
        ok(done(["두 번째에 받은 답"])),
      ],
      log,
    );
    const driver = makeDriver(home, api, clock);
    const turn = turnInput();
    const outcome = await driver.runTurn(turn.input);

    expect(outcome.outcome).toBe("done");
    expect(outcome.text).toBe("두 번째에 받은 답");
    expect(outcome.conversationId).toBe("v1_int_2");
    expect(turn.conversations).not.toContain("v1_int_1");
    expect(turn.conversations).toContain("v1_int_2");

    const creates = api.creates();
    expect(creates).toHaveLength(2);
    expect(creates[1]?.body).toEqual(creates[0]?.body);
    expect(creates[1]?.body?.model).toBe(MODEL);
    expect(creates[1]?.headers.get("x-goog-api-key")).toBe(KEY);

    // 앞 interaction이 failed로 끝난 것을 본 뒤에 새로 만든다
    const failedAt = log.indexOf("get v1_int_1 200", log.indexOf("get v1_int_1 200") + 1);
    expect(failedAt).toBeGreaterThan(-1);
    expect(log.indexOf("create v1_int_2")).toBeGreaterThan(failedAt);
    expect(log.slice(log.indexOf("create v1_int_2"))).not.toContain("get v1_int_1 200");

    const end = last(turn.progress);
    expect(end?.requests).toBe(2);
    expect(end?.retries).toBe(1);
    expect(end?.retryReason).toBe("minute_limit");
  });

  it("기다리는 GET이 3번 다시 불러도 실패하면 cancel을 보낸 뒤에 새로 만든다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const log: string[] = [];
    const api = fakeApi(
      clock,
      [
        ok(() => respond(503, { error: { code: 503, message: "unavailable" } })),
        ok(done(["살아남은 답"])),
      ],
      log,
    );
    const driver = makeDriver(home, api, clock);
    const outcome = await driver.runTurn(turnInput().input);

    expect(outcome.outcome).toBe("done");
    expect(outcome.text).toBe("살아남은 답");
    expect(api.gets("v1_int_1")).toHaveLength(4);
    expect(clock.sleeps).toContain(2000);
    expect(log.indexOf("cancel v1_int_1")).toBeGreaterThan(-1);
    expect(log.indexOf("create v1_int_2")).toBeGreaterThan(log.indexOf("cancel v1_int_1"));
  });
});

// ---------- (2) 대기 시간 ----------

describe("M13 다시 만들기: 대기 시간", () => {
  it("HTTP 429의 error.details retryDelay 37s만큼 기다린다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [
      httpError(429, {
        message: "Resource has been exhausted (e.g. check quota).",
        status: "RESOURCE_EXHAUSTED",
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "37s" }],
      }),
      ok(done()),
    ]);
    const driver = makeDriver(home, api, clock);
    const turn = turnInput();
    const outcome = await driver.runTurn(turn.input);

    expect(outcome.outcome).toBe("done");
    const [first, second] = api.creates();
    expect((second?.at ?? 0) - (first?.at ?? 0)).toBe(37_000);

    const waiting = turn.progress.find((p) => p.phase === "retrying");
    expect(waiting?.nextRetryAt).toBe(new Date(T0 + 37_000).toISOString());
    expect(turn.progress.some((p) => p.lastHttpStatus === 429)).toBe(true);
    const end = last(turn.progress);
    expect(end?.waitedMs).toBe(37_000);
    expect(end?.retries).toBe(1);
    expect(end?.retryReason).toBe("minute_limit");
  });

  it("details가 없으면 메시지의 retry in 12.5s를 쓴다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [
      ok(
        failed([
          {
            code: "RESOURCE_EXHAUSTED",
            message: `${MINUTE_LIMIT_MESSAGE} Please retry in 12.5s.`,
          },
        ]),
      ),
      ok(done()),
    ]);
    const driver = makeDriver(home, api, clock);
    const outcome = await driver.runTurn(turnInput().input);

    expect(outcome.outcome).toBe("done");
    const failedGet = api.gets("v1_int_1").at(-1);
    const second = api.creates()[1];
    expect((second?.at ?? 0) - (failedGet?.at ?? 0)).toBe(12_500);
  });

  it("힌트가 없으면 30, 60, 120초를 기다린다(random 0.5)", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [
      httpError(429, { message: "Too many requests", status: "RESOURCE_EXHAUSTED" }),
      httpError(429, { message: "Too many requests", status: "RESOURCE_EXHAUSTED" }),
      httpError(429, { message: "Too many requests", status: "RESOURCE_EXHAUSTED" }),
      ok(done()),
    ]);
    const driver = makeDriver(home, api, clock, () => 0.5);
    const outcome = await driver.runTurn(turnInput().input);

    expect(outcome.outcome).toBe("done");
    const at = api.creates().map((r) => r.at);
    expect(at).toHaveLength(4);
    expect(at.slice(1).map((t, i) => t - (at[i] ?? 0))).toEqual([30_000, 60_000, 120_000]);
  });

  it.each([
    [0, [24_000, 48_000, 96_000]],
    [0.75, [33_000, 66_000, 132_000]],
  ])("random()이 %s이면 ±20% 안에서 그만큼 바꾼다", async (r, expected) => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [
      httpError(429, { message: "Too many requests", status: "RESOURCE_EXHAUSTED" }),
      httpError(429, { message: "Too many requests", status: "RESOURCE_EXHAUSTED" }),
      httpError(429, { message: "Too many requests", status: "RESOURCE_EXHAUSTED" }),
      ok(done()),
    ]);
    const driver = makeDriver(home, api, clock, () => r);
    await driver.runTurn(turnInput().input);

    const at = api.creates().map((x) => x.at);
    expect(at.slice(1).map((t, i) => t - (at[i] ?? 0))).toEqual(expected);
  });
});

// ---------- (3) 상한 ----------

describe("M13 다시 만들기: 상한", () => {
  it("계속 분당 한도면 3번 다시 만든 뒤 멈추고, 횟수를 적고, 기다린 합이 10분 이하다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [
      ok(failed([{ code: "RESOURCE_EXHAUSTED", message: MINUTE_LIMIT_MESSAGE }])),
    ]);
    const driver = makeDriver(home, api, clock, () => 0.999);
    const turn = turnInput();
    const outcome = await driver.runTurn(turn.input);

    expect(outcome.outcome).toBe("failed");
    expect(outcome.conversationId).toBeNull();
    expect(turn.conversations).toEqual([]);
    expect(api.creates()).toHaveLength(4);
    expect(outcome.error).toMatch(KOREAN);
    expect(outcome.error).toMatch(/3\s*(번|회)/);
    expect(outcome.error).not.toMatch(VIDEO_HINT);
    expect(clock.now() - T0).toBeLessThanOrEqual(10 * MIN + 4 * 5_000);
    const end = last(turn.progress);
    expect(end?.retries).toBe(3);
    expect(end?.waitedMs).toBeLessThanOrEqual(10 * MIN);
  });

  it("다음 대기를 더하면 10분을 넘을 때 멈춘다(retryDelay 400s면 한 번만)", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [
      httpError(429, {
        message: "Resource has been exhausted (e.g. check quota).",
        status: "RESOURCE_EXHAUSTED",
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "400s" }],
      }),
    ]);
    const driver = makeDriver(home, api, clock);
    const turn = turnInput();
    const outcome = await driver.runTurn(turn.input);

    expect(outcome.outcome).toBe("failed");
    expect(api.creates()).toHaveLength(2);
    expect(outcome.error).toMatch(/1\s*(번|회)/);
    expect(last(turn.progress)?.waitedMs).toBe(400_000);
  });
});

// ---------- (4) 오류 분류와 문구 ----------

const LIMIT_429 = { message: "Too many requests", status: "RESOURCE_EXHAUSTED" };

describe("M13 오류 분류", () => {
  const cases: [string, CreateStep, string, number][] = [
    [
      "HTTP 401",
      httpError(401, { message: "API key not valid", status: "UNAUTHENTICATED" }),
      "key",
      0,
    ],
    [
      "HTTP 403",
      httpError(403, { message: "Permission denied", status: "PERMISSION_DENIED" }),
      "key",
      0,
    ],
    [
      "HTTP 404",
      httpError(404, { message: "models/x is not found", status: "NOT_FOUND" }),
      "not_found",
      0,
    ],
    [
      "HTTP 429 하루 한도(details)",
      httpError(429, {
        ...LIMIT_429,
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }],
          },
        ],
      }),
      "daily_limit",
      0,
    ],
    [
      "failed interaction 하루 한도",
      ok(failed([{ code: "RESOURCE_EXHAUSTED", message: "Quota exceeded: 20 requests per day" }])),
      "daily_limit",
      0,
    ],
    [
      "failed interaction 토큰 한도",
      ok(failed([{ message: "Rate limit exceeded: input tokens per minute" }])),
      "token_limit",
      1,
    ],
    ["HTTP 429", httpError(429, LIMIT_429), "minute_limit", 3],
    [
      "failed interaction quota",
      ok(failed([{ message: "Quota exceeded for this model" }])),
      "minute_limit",
      3,
    ],
    ["HTTP 503", httpError(503, { message: "busy", status: "X" }), "busy", 3],
    [
      "failed interaction 붐빔",
      ok(failed([{ code: "UNAVAILABLE", message: "The model is overloaded" }])),
      "busy",
      3,
    ],
    ["HTTP 500", httpError(500, { message: "oops", status: "X" }), "transient", 1],
    ["네트워크 오류", networkError(), "transient", 1],
    ["ID 없는 응답", { reply: () => respond(200, { status: "in_progress" }) }, "transient", 1],
    [
      "읽을 수 없는 응답",
      { reply: () => new Response("<html>bad gateway</html>", { status: 200 }) },
      "transient",
      1,
    ],
    [
      "failed interaction INTERNAL",
      ok(failed([{ code: "INTERNAL", message: "An internal error has occurred" }])),
      "transient",
      1,
    ],
    [
      "HTTP 400",
      httpError(400, { message: 'Unknown name "foo"', status: "INVALID_ARGUMENT" }),
      "bad_request",
      0,
    ],
    ["모르는 failed", ok(failed([{ message: "something odd happened" }])), "bad_request", 0],
  ];

  it.each(cases)("%s는 %s이고 %i번 다시 만든다", async (_name, step, kind, retries) => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [step]);
    const driver = makeDriver(home, api, clock);
    const turn = turnInput();
    const outcome = await driver.runTurn(turn.input);

    expect(outcome.outcome).toBe("failed");
    expect(api.creates()).toHaveLength(retries + 1);
    const errors = events(turn.raw, "gemini_api_error");
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors.every((e) => e.kind === kind)).toBe(true);
    expect(outcome.error).toMatch(KOREAN);
    if (retries > 0) {
      expect(outcome.error).toMatch(new RegExp(`${retries}\\s*(번|회)`));
      expect(last(turn.progress)?.retryReason).toBe(kind);
    }
  });

  it.each([
    ["key", httpError(401, { message: "API key not valid", status: "UNAUTHENTICATED" })],
    ["key 403", httpError(403, { message: "Permission denied", status: "PERMISSION_DENIED" })],
    [
      "daily",
      httpError(429, { message: "Quota exceeded: requests per day", status: "RESOURCE_EXHAUSTED" }),
    ],
    ["not_found", httpError(404, { message: "model not found", status: "NOT_FOUND" })],
    [
      "bad_request 영상 무관",
      httpError(400, {
        message: "Invalid value at 'generation_config'",
        status: "INVALID_ARGUMENT",
      }),
    ],
    ["minute", httpError(429, LIMIT_429)],
    ["busy", httpError(503, { message: "overloaded", status: "UNAVAILABLE" })],
  ])("%s 오류에는 영상 공개 안내를 붙이지 않는다", async (_name, step) => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [step]);
    const driver = makeDriver(home, api, clock);
    const outcome = await driver.runTurn(turnInput().input);
    expect(outcome.outcome).toBe("failed");
    expect(outcome.error).toMatch(KOREAN);
    expect(outcome.error).not.toMatch(VIDEO_HINT);
  });

  it.each([
    ["video", "Video is not accessible"],
    ["youtube", "Cannot fetch YouTube content"],
    ["private", "The requested resource is private"],
    ["unlisted", "Unlisted content is not supported"],
  ])("bad_request이고 API 메시지에 %s가 있으면 영상 공개 안내를 붙인다", async (_word, message) => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [httpError(400, { message, status: "INVALID_ARGUMENT" })]);
    const driver = makeDriver(home, api, clock);
    const outcome = await driver.runTurn(turnInput().input);
    expect(outcome.outcome).toBe("failed");
    expect(api.creates()).toHaveLength(1);
    expect(outcome.error).toContain(message);
    expect(outcome.error).toMatch(VIDEO_HINT);
  });

  it("failed interaction의 errors 메시지에 영상 말이 있으면 bad_request에 영상 안내를 붙인다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [ok(failed([{ message: "Video is private" }]))]);
    const driver = makeDriver(home, api, clock);
    const outcome = await driver.runTurn(turnInput().input);
    expect(outcome.outcome).toBe("failed");
    expect(api.creates()).toHaveLength(1);
    expect(outcome.error).toMatch(VIDEO_HINT);
  });

  it.each([
    ["12월 17일 22:30 KST", T0, /12월\s*18일\s*17:00/],
    ["12월 17일 16:00 KST", Date.parse("2026-12-17T07:00:00.000Z"), /12월\s*17일\s*17:00/],
    ["7월 1일 12:00 KST(서머타임)", Date.parse("2026-07-01T03:00:00.000Z"), /7월\s*1일\s*16:00/],
  ])(
    "하루 한도는 다시 만들지 않고 다음 초기화 시각을 한국 시간으로 적는다(%s)",
    async (_n, start, reset) => {
      const home = await temporaryDir();
      const clock = fakeClock(start);
      const api = fakeApi(clock, [
        ok(
          failed([
            {
              code: "RESOURCE_EXHAUSTED",
              message:
                "Quota exceeded for metric generate_content_free_tier_requests, limit: 20, GenerateRequestsPerDayPerProjectPerModel-FreeTier",
            },
          ]),
        ),
      ]);
      const driver = makeDriver(home, api, clock);
      const outcome = await driver.runTurn(turnInput().input);
      expect(outcome.outcome).toBe("failed");
      expect(api.creates()).toHaveLength(1);
      expect(outcome.error).toMatch(/한국 시간/);
      expect(outcome.error).toMatch(reset);
      expect(outcome.error).not.toMatch(VIDEO_HINT);
    },
  );

  it("키 오류는 다시 만들지 않고 키를 드러내지 않는다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [
      httpError(403, { message: `API key ${KEY} was blocked`, status: "PERMISSION_DENIED" }),
    ]);
    const driver = makeDriver(home, api, clock);
    const turn = turnInput();
    const outcome = await driver.runTurn(turn.input);
    expect(outcome.outcome).toBe("failed");
    expect(api.creates()).toHaveLength(1);
    expect(outcome.error).not.toContain(KEY);
    for (const line of turn.raw) expect(line).not.toContain(KEY);
  });
});

// ---------- (5), (6) 실패한 작업 복구 ----------

describe("M13 실패한 작업 복구", () => {
  it("첫 턴이 실패한 작업에 steer하면 previous_interaction_id 없이 원래 지시와 영상, 새 지시를 보낸다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    let pendingSeenAtCreate = false;
    const api = fakeApi(clock, [
      {
        reply: () => {
          pendingSeenAtCreate = existsSync(pendingFile(home));
          return respond(400, { error: { code: 400, message: "something odd", status: "X" } });
        },
      },
      ok(done(["복구된 답"])),
    ]);
    const driver = makeDriver(home, api, clock);

    const first = turnInput();
    const firstOutcome = await driver.runTurn(first.input);
    expect(firstOutcome.outcome).toBe("failed");
    expect(firstOutcome.conversationId).toBeNull();
    expect(pendingSeenAtCreate).toBe(true);
    const pending = JSON.parse(await readFile(pendingFile(home), "utf8")) as { prompt: string };
    expect(pending.prompt).toBe(ORIGINAL_PROMPT);

    const second = turnInput({ prompt: "다시 해 줘", conversationId: firstOutcome.conversationId });
    const outcome = await driver.runTurn(second.input);
    expect(outcome.outcome).toBe("done");
    expect(outcome.text).toBe("복구된 답");

    const body = api.creates()[1]?.body ?? null;
    expect(body).not.toHaveProperty("previous_interaction_id");
    const text = inputText(body);
    expect(text).toContain(ORIGINAL_PROMPT);
    expect(text).toContain("다시 해 줘");
    expect(text.indexOf(ORIGINAL_PROMPT)).toBeLessThan(text.indexOf("다시 해 줘"));
    expect(text).toContain(`${ORIGINAL_PROMPT}\n\n다시 해 줘`);
    expect(inputVideos(body)).toEqual([
      { type: "video", uri: watch("dQw4w9WgXcQ"), processing: "static" },
    ]);
    expect(existsSync(pendingFile(home))).toBe(false);
  });

  it("failed interaction으로 끝난 첫 턴도 ID를 알리지 않고, 다음 턴이 처음부터 다시 보낸다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [
      ok(failed([{ message: "Quota exceeded: 20 requests per day" }])),
      ok(done(["복구된 답"])),
    ]);
    const driver = makeDriver(home, api, clock);

    const first = turnInput();
    const firstOutcome = await driver.runTurn(first.input);
    expect(firstOutcome.outcome).toBe("failed");
    expect(firstOutcome.conversationId).toBeNull();
    expect(first.conversations).toEqual([]);

    const second = turnInput({ prompt: "다시 해 줘", conversationId: null });
    const outcome = await driver.runTurn(second.input);
    expect(outcome.outcome).toBe("done");
    expect(outcome.conversationId).toBe("v1_int_2");
    const body = api.creates()[1]?.body ?? null;
    expect(body).not.toHaveProperty("previous_interaction_id");
    expect(inputText(body)).toContain(ORIGINAL_PROMPT);
    expect(inputVideos(body)).toHaveLength(1);
  });

  it("완료된 뒤의 steer는 완료된 ID로 잇고 영상을 다시 보내지 않는다. 사이에 실패한 턴이 있어도 같다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [
      ok(done(["요약"])),
      ok(failed([{ message: "Quota exceeded: 20 requests per day" }])),
      ok(done(["후속 답"])),
    ]);
    const driver = makeDriver(home, api, clock);

    const first = await driver.runTurn(turnInput().input);
    expect(first.outcome).toBe("done");
    expect(first.conversationId).toBe("v1_int_1");
    expect(existsSync(pendingFile(home))).toBe(false);

    const secondTurn = turnInput({ prompt: "2분쯤 장면은?", conversationId: "v1_int_1" });
    const second = await driver.runTurn(secondTurn.input);
    expect(second.outcome).toBe("failed");
    expect(second.conversationId).toBe("v1_int_1");
    expect(secondTurn.conversations).not.toContain("v1_int_2");
    expect(api.creates()[1]?.body?.previous_interaction_id).toBe("v1_int_1");

    const third = await driver.runTurn(
      turnInput({ prompt: "다시 해 줘", conversationId: second.conversationId }).input,
    );
    expect(third.outcome).toBe("done");
    const body = api.creates()[2]?.body ?? null;
    expect(body?.previous_interaction_id).toBe("v1_int_1");
    expect(inputVideos(body)).toEqual([]);
    const text = inputText(body);
    expect(text).toContain("2분쯤 장면은?\n\n다시 해 줘");
    expect(text).not.toContain(ORIGINAL_PROMPT);
  });

  it("작업마다 남은 요청이 따로다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [
      httpError(400, { message: "something odd", status: "X" }),
      ok(done()),
    ]);
    const driver = makeDriver(home, api, clock);
    await driver.runTurn(turnInput().input);
    await driver.runTurn(turnInput({ prompt: "다른 일", job: { id: JOB_B } }).input);
    const body = api.creates()[1]?.body ?? null;
    expect(inputText(body)).not.toContain(ORIGINAL_PROMPT);
    expect(existsSync(pendingFile(home, JOB_A))).toBe(true);
  });
});

// ---------- (7) model별 차례 ----------

describe("M13 model별 차례", () => {
  it("같은 model의 두 작업은 둘째가 queued로 기다렸다가 첫째가 끝난 뒤에 만든다", async () => {
    const home = await temporaryDir();
    const log: string[] = [];
    const g = gate();
    const clockA = fakeClock();
    const apiA = fakeApi(clockA, [ok(whenOpen(g, done(["A 답"])))], log);
    const clockB = fakeClock();
    const apiB = fakeApi(clockB, [ok(done(["B 답"]))]);
    const turnA = turnInput();
    const turnB = turnInput({ job: { id: JOB_B } });

    const runA = makeDriver(home, apiA, clockA).runTurn(turnA.input);
    await waitUntil(() => apiA.gets().length > 0);
    let finishedA = false;
    const doneA = runA.then((o) => {
      finishedA = true;
      log.push("A finished");
      return o;
    });
    const runB = makeDriver(home, apiB, clockB).runTurn(turnB.input);
    await waitUntil(() => turnB.progress.some((p) => p.phase === "queued"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(apiB.creates()).toHaveLength(0);
    expect(finishedA).toBe(false);
    expect(clockB.sleeps).toContain(2000);

    g.open();
    const [a, b] = await Promise.all([doneA, runB]);
    expect(a.outcome).toBe("done");
    expect(b.outcome).toBe("done");
    expect(apiB.creates()).toHaveLength(1);
    expect(log).toContain("get v1_int_1 200");
  });

  it("다른 model은 함께 돈다", async () => {
    const home = await temporaryDir();
    const g = gate();
    const clockA = fakeClock();
    const apiA = fakeApi(clockA, [ok(whenOpen(g, done(["A 답"])))]);
    const clockB = fakeClock();
    const apiB = fakeApi(clockB, [ok(done(["B 답"]))]);

    const runA = makeDriver(home, apiA, clockA).runTurn(turnInput().input);
    await waitUntil(() => apiA.gets().length > 0);
    const b = await makeDriver(home, apiB, clockB).runTurn(
      turnInput({ job: { id: JOB_B, model: "gemini-3.8-pro" } }).input,
    );
    expect(b.outcome).toBe("done");
    expect(apiB.creates()[0]?.body?.model).toBe("gemini-3.8-pro");
    g.open();
    expect((await runA).outcome).toBe("done");
  });

  it("다른 회사 폴더면 같은 model이어도 함께 돈다", async () => {
    const homeA = await temporaryDir();
    const homeB = await temporaryDir();
    const g = gate();
    const clockA = fakeClock();
    const apiA = fakeApi(clockA, [ok(whenOpen(g, done(["A 답"])))]);
    const clockB = fakeClock();
    const apiB = fakeApi(clockB, [ok(done(["B 답"]))]);

    const runA = makeDriver(homeA, apiA, clockA).runTurn(turnInput().input);
    await waitUntil(() => apiA.gets().length > 0);
    const b = await makeDriver(homeB, apiB, clockB).runTurn(
      turnInput({ job: { id: JOB_B } }).input,
    );
    expect(b.outcome).toBe("done");
    g.open();
    expect((await runA).outcome).toBe("done");
  });
});

// ---------- (8) 폴링과 긴 interaction ----------

describe("M13 폴링", () => {
  it("상태 조회만으로는 lastActivityAt이 바뀌지 않고 lastOkAt만 바뀐다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [ok(running, running, running, running, done())]);
    const driver = makeDriver(home, api, clock);
    const turn = turnInput();
    const outcome = await driver.runTurn(turn.input);
    expect(outcome.outcome).toBe("done");

    // 마지막 알림은 completed를 받아 in_progress를 벗어난 것이다
    const waiting = turn.progress.slice(0, -1).filter((p) => p.phase === "waiting_api");
    expect(waiting.length).toBeGreaterThanOrEqual(2);
    expect(new Set(waiting.map((p) => p.lastActivityAt)).size).toBe(1);
    expect(waiting[0]?.lastActivityAt).not.toBeNull();
    const okTimes = new Set(turn.progress.map((p) => p.lastOkAt).filter((t) => t));
    expect(okTimes.size).toBeGreaterThanOrEqual(3);
    // completed를 받으면 in_progress를 벗어났으므로 바뀐다
    expect(last(turn.progress)?.lastActivityAt).not.toBe(waiting[0]?.lastActivityAt);
    expect(last(turn.progress)?.requests).toBe(1);
    expect(last(turn.progress)?.lastHttpStatus).toBe(200);
  });

  it("만든 뒤 1분 동안은 5초마다, 그 뒤는 15초마다 묻는다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [
      ok((id) => (clock.now() - T0 >= 3 * MIN ? done()(id) : running(id))),
    ]);
    const driver = makeDriver(home, api, clock);
    const outcome = await driver.runTurn(turnInput().input);
    expect(outcome.outcome).toBe("done");

    const created = api.creates()[0]?.at ?? 0;
    const times = api.gets().map((g) => g.at - created);
    expect(times[0]).toBeLessThanOrEqual(5_000);
    for (let i = 1; i < times.length; i += 1) {
      const previous = times[i - 1] ?? 0;
      const gap = (times[i] ?? 0) - previous;
      if (previous < 55_000) expect(gap).toBe(5_000);
      if (previous >= 60_000) expect(gap).toBe(15_000);
    }
    expect(times.filter((t) => t > 60_000).length).toBeGreaterThanOrEqual(5);
  });

  it("in_progress가 45분을 넘으면 cancel을 보내고 다시 만들지 않고 실패한다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [ok(running)]);
    const driver = makeDriver(home, api, clock);
    const turn = turnInput();
    const outcome = await driver.runTurn(turn.input);

    expect(outcome.outcome).toBe("failed");
    expect(outcome.error).toMatch(KOREAN);
    expect(outcome.conversationId).toBeNull();
    expect(api.creates()).toHaveLength(1);
    const cancels = api.cancels();
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.id).toBe("v1_int_1");
    const elapsed = (cancels[0]?.at ?? 0) - (api.creates()[0]?.at ?? 0);
    expect(elapsed).toBeGreaterThanOrEqual(45 * MIN);
    expect(elapsed).toBeLessThanOrEqual(45 * MIN + 15_000);
    expect(events(turn.raw, "gemini_api_error").some((e) => e.kind === "too_long")).toBe(true);
  });
});

// ---------- (9) 중단 ----------

describe("M13 중단", () => {
  it("다시 만들려고 기다리는 중 중단하면 곧바로 cancelled로 끝나고 새로 만들지 않는다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const controller = new AbortController();
    clock.onSleep = (ms) => {
      if (ms >= 20_000) controller.abort();
    };
    const api = fakeApi(clock, [httpError(429, LIMIT_429), ok(done())]);
    const driver = makeDriver(home, api, clock);
    const outcome = await driver.runTurn(turnInput({ signal: controller.signal }).input);

    expect(outcome.outcome).toBe("cancelled");
    expect(api.creates()).toHaveLength(1);
    expect(existsSync(pendingFile(home))).toBe(false);
  });

  it("다른 작업이 남긴 쉬는 시각을 기다리는 중 중단하면 만들지 않는다", async () => {
    const home = await temporaryDir();
    await mkdir(join(home, "gemini-api", "cooldown"), { recursive: true });
    await writeFile(
      cooldownFile(home),
      JSON.stringify({ until: new Date(T0 + 90_000).toISOString() }),
    );
    const clock = fakeClock();
    const controller = new AbortController();
    clock.onSleep = () => controller.abort();
    const api = fakeApi(clock, [ok(done())]);
    const driver = makeDriver(home, api, clock);
    const outcome = await driver.runTurn(turnInput({ signal: controller.signal }).input);
    expect(outcome.outcome).toBe("cancelled");
    expect(api.creates()).toHaveLength(0);
  });

  it("model 차례를 기다리는 중 중단하면 곧바로 cancelled다", async () => {
    const home = await temporaryDir();
    const g = gate();
    const clockA = fakeClock();
    const apiA = fakeApi(clockA, [ok(whenOpen(g, done()))]);
    const runA = makeDriver(home, apiA, clockA).runTurn(turnInput().input);
    await waitUntil(() => apiA.gets().length > 0);

    const clockB = fakeClock();
    const apiB = fakeApi(clockB, [ok(done())]);
    const controller = new AbortController();
    const turnB = turnInput({ job: { id: JOB_B }, signal: controller.signal });
    const runB = makeDriver(home, apiB, clockB).runTurn(turnB.input);
    await waitUntil(() => turnB.progress.some((p) => p.phase === "queued"));
    controller.abort();
    const b = await runB;
    expect(b.outcome).toBe("cancelled");
    expect(apiB.creates()).toHaveLength(0);
    g.open();
    await runA;
  });

  it("도는 interaction을 중단하면 cancel을 보내고 그 ID를 돌려주지 않는다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const controller = new AbortController();
    const api = fakeApi(clock, [
      ok((id) => {
        controller.abort();
        return running(id);
      }),
    ]);
    const driver = makeDriver(home, api, clock);
    const turn = turnInput({ signal: controller.signal });
    const outcome = await driver.runTurn(turn.input);
    expect(outcome.outcome).toBe("cancelled");
    expect(outcome.conversationId).toBeNull();
    expect(turn.conversations).toEqual([]);
    expect(api.cancels()).toHaveLength(1);
    expect(api.creates()).toHaveLength(1);
    expect(existsSync(pendingFile(home))).toBe(false);
  });
});

// ---------- (10) 기록 ----------

describe("M13 기록과 사용량", () => {
  it("만들기마다 gemini_api_request, 실패마다 gemini_api_error를 남기고 키를 가린다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const errorBody = {
      error: {
        code: 429,
        message: `Too many requests for key ${KEY}`,
        status: "RESOURCE_EXHAUSTED",
      },
    };
    const api = fakeApi(clock, [
      { reply: () => respond(429, errorBody) },
      ok(failed([{ code: "RESOURCE_EXHAUSTED", message: `${MINUTE_LIMIT_MESSAGE} key=${KEY}` }])),
      ok(done(["답"], { total_input_tokens: 10, total_output_tokens: 2 })),
    ]);
    const driver = makeDriver(home, api, clock);
    const turn = turnInput();
    const outcome = await driver.runTurn(turn.input);
    expect(outcome.outcome).toBe("done");

    const requests = events(turn.raw, "gemini_api_request");
    expect(requests).toHaveLength(3);
    for (const r of requests) {
      expect(r.model).toBe(MODEL);
      expect(typeof r.at).toBe("string");
      expect(r).toHaveProperty("retry");
    }
    expect(requests[0]?.retry).toBeFalsy();
    expect(requests[1]?.retry).toBeTruthy();
    expect(requests[2]?.retry).toBeTruthy();

    const errors = events(turn.raw, "gemini_api_error");
    expect(errors).toHaveLength(2);
    const [http, interaction] = errors;
    expect(http).toMatchObject({ kind: "minute_limit", http_status: 429 });
    expect(typeof http?.at).toBe("string");
    expect(http).toHaveProperty("interaction_status");
    expect(JSON.stringify(http?.raw)).toContain("Too many requests for key ***");
    expect(http?.raw).toMatchObject({ error: { status: "RESOURCE_EXHAUSTED" } });
    expect(interaction).toMatchObject({ kind: "minute_limit", interaction_status: "failed" });
    expect(interaction).toHaveProperty("http_status");
    expect(interaction?.raw).toMatchObject({ status: "failed" });
    expect(JSON.stringify(interaction?.raw)).toContain("RESOURCE_EXHAUSTED");

    for (const line of turn.raw) expect(line).not.toContain(KEY);
    expect(outcome.error ?? "").not.toContain(KEY);
  });

  it("usageReader는 gemini_api_request 줄을 요청 한 번으로 센다", async () => {
    const home = await temporaryDir();
    const clock = fakeClock();
    const api = fakeApi(clock, [
      httpError(429, LIMIT_429),
      ok(done(["답"], { total_input_tokens: 10 })),
    ]);
    const driver = makeDriver(home, api, clock);
    const turn = turnInput();
    await driver.runTurn(turn.input);

    const read = driver.usageReader();
    const counted = turn.raw.map(read).filter((u) => u !== null);
    const requestCounts = counted.filter((u) => u.requests === 1);
    expect(requestCounts).toEqual([
      { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, requests: 1 },
      { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, requests: 1 },
    ]);
    expect(counted).toContainEqual(expect.objectContaining({ input: 10 }));
    expect(read(JSON.stringify({ gemini_api_error: { kind: "busy" } }))).toBeNull();
  });
});

// ---------- (11) 쉬는 시각 ----------

describe("M13 쉬는 시각", () => {
  it("다시 만들기로 정하면 cooldown 파일에 끝 시각을 남기고, 다른 작업의 만들기를 그때까지 늦춘다", async () => {
    const home = await temporaryDir();
    const clockA = fakeClock();
    const apiA = fakeApi(clockA, [
      httpError(429, {
        ...LIMIT_429,
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "37s" }],
      }),
      ok(done()),
    ]);
    const outcomeA = await makeDriver(home, apiA, clockA).runTurn(turnInput().input);
    expect(outcomeA.outcome).toBe("done");
    const until = new Date(T0 + 37_000).toISOString();
    const stored = JSON.parse(await readFile(cooldownFile(home), "utf8")) as { until: string };
    expect(stored.until).toBe(until);

    // B의 시계는 A가 쉬기 시작한 때에 있다
    const clockB = fakeClock(T0 + 10_000);
    const apiB = fakeApi(clockB, [ok(done())]);
    const turnB = turnInput({ job: { id: JOB_B } });
    const outcomeB = await makeDriver(home, apiB, clockB).runTurn(turnB.input);
    expect(outcomeB.outcome).toBe("done");
    expect(apiB.creates()[0]?.at).toBe(T0 + 37_000);
    const queued = turnB.progress.find((p) => p.phase === "queued" && p.nextRetryAt);
    expect(queued?.nextRetryAt).toBe(until);
    expect(turnB.progress.some((p) => p.phase === "retrying")).toBe(false);
  });

  it("지난 시각이면 기다리지 않는다", async () => {
    const home = await temporaryDir();
    await mkdir(join(home, "gemini-api", "cooldown"), { recursive: true });
    await writeFile(
      cooldownFile(home),
      JSON.stringify({ until: new Date(T0 - 1_000).toISOString() }),
    );
    const clock = fakeClock();
    const api = fakeApi(clock, [ok(done())]);
    const outcome = await makeDriver(home, api, clock).runTurn(turnInput().input);
    expect(outcome.outcome).toBe("done");
    expect(api.creates()[0]?.at).toBe(T0);
  });

  it("다른 model의 쉬는 시각은 상관하지 않는다", async () => {
    const home = await temporaryDir();
    await mkdir(join(home, "gemini-api", "cooldown"), { recursive: true });
    await writeFile(
      cooldownFile(home, "gemini-3.8-pro"),
      JSON.stringify({ until: new Date(T0 + 90_000).toISOString() }),
    );
    const clock = fakeClock();
    const api = fakeApi(clock, [ok(done())]);
    const outcome = await makeDriver(home, api, clock).runTurn(turnInput().input);
    expect(outcome.outcome).toBe("done");
    expect(api.creates()[0]?.at).toBe(T0);
  });
});
