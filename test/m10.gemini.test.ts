// M10 명세(docs/m10-spec.md) 기반 테스트: 앱별 대기 상한과 일꾼 사용량.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { WorkerDriver } from "../src/engine/local/driver.js";
import { createDrivers } from "../src/engine/local/drivers.js";
import { type JobRecord, JobStore } from "../src/engine/local/job-store.js";
import { LocalEngine } from "../src/engine/local/local-engine.js";
import { initialState } from "../src/engine/local/runner.js";
import {
  EngineError,
  type TokenUsage,
  type UsageQuery,
  type UsageReport,
} from "../src/engine/types.js";
import { createAccessVerifier } from "../src/http/access.js";
import { createHttpHandler } from "../src/http/handler.js";
import { createServer, type ServerOptions } from "../src/mcp/server.js";
import { CLAUDE_WAIT_MAX_SECONDS, waitMaxSecondsFor } from "../src/mcp/wait-limit.js";
import { FakeClock, FakeEngine } from "./fake-engine.js";
import { temporaryDir } from "./m2-fixtures.js";

const FIXTURE_DIR = join(process.cwd(), "test", "fixtures", "m10-usage");

// test/fixtures/m10-usage/{agy,codex,claude}.jsonl에서 직접 계산한 기대값.
const AGY_LINE_USAGES: (TokenUsage | null)[] = [
  null, // 1: init
  { input: 4106, cacheRead: 0, cacheWrite: 0, output: 427 }, // 2: step 1
  { input: 3751, cacheRead: 1663, cacheWrite: 0, output: 157 }, // 3: step 3
  { input: 4198, cacheRead: 5412, cacheWrite: 0, output: 159 }, // 4: step 6
  { input: 3645, cacheRead: 9608, cacheWrite: 0, output: 200 }, // 5: step 8
  { input: 7985, cacheRead: 13251, cacheWrite: 0, output: 357 }, // 6: step 11
  { input: 5663, cacheRead: 21234, cacheWrite: 0, output: 157 }, // 7: step 15
  { input: 2959, cacheRead: 24848, cacheWrite: 0, output: 158 }, // 8: step 17
  { input: 2897, cacheRead: 25758, cacheWrite: 0, output: 133 }, // 9: step 19
  { input: 2431, cacheRead: 26606, cacheWrite: 0, output: 119 }, // 10: step 21
  { input: 2190, cacheRead: 29035, cacheWrite: 0, output: 1549 }, // 11: step 23
  { input: 3852, cacheRead: 29176, cacheWrite: 0, output: 323 }, // 12: step 26
  { input: 2358, cacheRead: 31223, cacheWrite: 0, output: 599 }, // 13: step 29
  { input: 2701, cacheRead: 31532, cacheWrite: 0, output: 212 }, // 14: step 31
  { input: 2727, cacheRead: 32184, cacheWrite: 0, output: 753 }, // 15: step 33
  { input: 3146, cacheRead: 32862, cacheWrite: 0, output: 1462 }, // 16: step 35
  null, // 17: result 1 (대화 누계라 세지 않음)
  null, // 18: init
  { input: 2838, cacheRead: 34909, cacheWrite: 0, output: 325 }, // 19: step 38
  { input: 2215, cacheRead: 36006, cacheWrite: 0, output: 293 }, // 20: step 40
  { input: 2170, cacheRead: 36473, cacheWrite: 0, output: 259 }, // 21: step 43
  { input: 2657, cacheRead: 36594, cacheWrite: 0, output: 2081 }, // 22: step 45
  { input: 4334, cacheRead: 39249, cacheWrite: 0, output: 1062 }, // 23: step 48
  { input: 3368, cacheRead: 41534, cacheWrite: 0, output: 92 }, // 24: step 50
  { input: 2485, cacheRead: 42853, cacheWrite: 0, output: 1637 }, // 25: step 52
  null, // 26: result 2 (대화 누계라 세지 않음)
  null, // 27: 깨진 줄
];
const AGY_TOTAL: TokenUsage = {
  input: 74676,
  cacheRead: 582010,
  cacheWrite: 0,
  output: 12514,
};

const CODEX_LINE_USAGES: (TokenUsage | null)[] = [
  null, // 1: thread/started
  null, // 2: turn/started
  { input: 2406, cacheRead: 10368, cacheWrite: 0, output: 88 }, // 3: 첫 total (12774 - 10368)
  null, // 4: 같은 total 반복 -> null
  null, // 5: turn/completed (interrupted)
  null, // 6: resume 직후 같은 total 반복 -> null
  null, // 7: turn/started
  { input: 76, cacheRead: 12887, cacheWrite: 0, output: 8 }, // 8: 앞 total과의 차이 ((25737-23255)-2406)
  null, // 9: turn/completed
  null, // 10: 깨진 줄
];
const CODEX_TOTAL: TokenUsage = {
  input: 2482,
  cacheRead: 23255,
  cacheWrite: 0,
  output: 96,
};

const CLAUDE_LINE_USAGES: (TokenUsage | null)[] = [
  null, // 1: assistant
  null, // 2: assistant
  { input: 1227, cacheRead: 37395, cacheWrite: 0, output: 109 }, // 3: result 1
  null, // 4: assistant
  null, // 5: assistant
  null, // 6: assistant
  null, // 7: assistant
  null, // 8: assistant
  { input: 8, cacheRead: 30625, cacheWrite: 5008, output: 517 }, // 9: result 2
  null, // 10: assistant
  null, // 11: assistant
  null, // 12: assistant
  null, // 13: assistant
  null, // 14: assistant
  { input: 6, cacheRead: 30431, cacheWrite: 8495, output: 480 }, // 15: result 3
  null, // 16: assistant
  null, // 17: assistant
  { input: 6, cacheRead: 23552, cacheWrite: 2250, output: 318 }, // 18: result 4
  null, // 19: 깨진 줄
];
const CLAUDE_TOTAL: TokenUsage = {
  input: 1247,
  cacheRead: 122003,
  cacheWrite: 15753,
  output: 1424,
};

function sumUsage(items: (TokenUsage | null)[]): TokenUsage {
  const total: TokenUsage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const item of items) {
    if (!item) continue;
    total.input += item.input;
    total.cacheRead += item.cacheRead;
    total.cacheWrite += item.cacheWrite;
    total.output += item.output;
  }
  return total;
}

async function readFixtureLines(name: string): Promise<string[]> {
  const raw = await readFile(join(FIXTURE_DIR, name), "utf8");
  return raw.replace(/\r?\n$/, "").split(/\r?\n/);
}

/** FakeEngine에 usage 기록/응답 제어만 덧붙인 테스트 전용 엔진. 공용 fake-engine.ts는 고치지 않는다. */
function makeTestEngine() {
  const base = new FakeEngine();
  const usageCalls: UsageQuery[] = [];
  let usageReport: UsageReport | null = null;
  let usageError: Error | null = null;

  const engine = Object.assign(base, {
    async usage(query: UsageQuery): Promise<UsageReport> {
      usageCalls.push(query);
      if (usageError) throw usageError;
      if (!base.available) {
        throw new EngineError(
          "engine_unavailable",
          "가짜 엔진이 꺼져 있습니다. 켜고 다시 시도하세요.",
        );
      }
      return (
        usageReport ?? {
          since: query.since.toISOString(),
          groups: [],
          unknown: [],
        }
      );
    },
  });

  return {
    engine,
    usageCalls,
    setUsageReport(report: UsageReport) {
      usageReport = report;
    },
    setUsageError(error: Error | null) {
      usageError = error;
    },
  };
}

async function connectAs(
  engine: Parameters<typeof createServer>[0],
  clientName: string,
  options: ServerOptions = {},
) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(engine, options).connect(serverSide);
  const client = new Client({ name: clientName, version: "0.0.0" });
  onTestFinished(() => client.close());
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    return {
      isError: res.isError === true,
      data: res.structuredContent as Record<string, unknown> | undefined,
    };
  };
  return { client, call };
}

async function startRunningJob(engine: FakeEngine) {
  return (
    await engine.start({
      provider: "codex",
      prompt: "긴 작업",
      cwd: process.cwd(),
      network: { domains: [] },
    })
  ).jobId;
}

/** 2026-07-28 HTTP 요청으로 _meta의 clientInfo를 실어 도구를 부르는 보조 함수. */
async function createModernHttpCaller(
  engine: Parameters<typeof createServer>[0],
  serverOptions: ServerOptions = {},
) {
  const host = "mcp.example.test";
  const config = {
    public_hostname: host,
    access_team_domain: "demo.cloudflareaccess.com",
    access_audience: "a".repeat(64),
    allowed_email: "alice@example.test",
  };
  const pair = await generateKeyPair("RS256", { extractable: true });
  const jwk = await exportJWK(pair.publicKey);
  const verify = createAccessVerifier(config, createLocalJWKSet({ keys: [jwk] }));
  const nowSec = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({
    iss: "https://demo.cloudflareaccess.com",
    aud: config.access_audience,
    email: config.allowed_email,
    exp: nowSec + 600,
    iat: nowSec - 60,
    sub: "m10-test-sub",
  })
    .setProtectedHeader({ alg: "RS256" })
    .sign(pair.privateKey);

  const handle = createHttpHandler({
    engine,
    verify,
    publicHostname: host,
    log: () => {},
    serverOptions,
  });

  return async function callModern(
    toolName: string,
    args: Record<string, unknown>,
    clientInfo?: { name: string; version: string },
  ) {
    const version = "2026-07-28";
    const headers = new Headers({
      host,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": version,
      "mcp-method": "tools/call",
      "mcp-name": toolName,
      "cf-access-jwt-assertion": token,
    });
    const meta: Record<string, unknown> = {
      "io.modelcontextprotocol/protocolVersion": version,
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    if (clientInfo) {
      meta["io.modelcontextprotocol/clientInfo"] = clientInfo;
    }
    const res = await handle(
      new Request(`https://${host}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: toolName, arguments: args, _meta: meta },
        }),
      }),
    );
    const body = await res.text();
    expect(res.status, body).toBe(200);
    const dataLine = body
      .split(/\r?\n/)
      .find((line) => line.startsWith("data:"))
      ?.slice(5);
    const payload = JSON.parse(dataLine ?? body) as {
      result: { isError?: boolean; structuredContent?: Record<string, unknown> };
    };
    return {
      isError: payload.result.isError === true,
      data: payload.result.structuredContent,
    };
  };
}

// ============================================================================
// 1. 앱별 대기 상한: waitMaxSecondsFor & wait/gather MCP 호출
// ============================================================================

describe("waitMaxSecondsFor", () => {
  it("CLAUDE_WAIT_MAX_SECONDS는 200이다", () => {
    expect(CLAUDE_WAIT_MAX_SECONDS).toBe(200);
  });

  it.each([
    "claude-ai",
    "claude-code",
    "Claude Desktop",
    "CLAUDE",
    "my-claude-wrapper",
    "anthropic",
    "Anthropic-Client",
    "ANTHROPIC_MCP",
  ])("이름에 claude나 anthropic이 들어 있는 %s는 대소문자 무관하게 200초다", (clientName) => {
    expect(waitMaxSecondsFor(clientName, 45)).toBe(200);
    expect(waitMaxSecondsFor(clientName, 30)).toBe(200);
    expect(waitMaxSecondsFor(clientName, 60)).toBe(200);
    expect(waitMaxSecondsFor(clientName, 300)).toBe(200);
  });

  it.each(["openai-mcp", "chatgpt", "codex", "cursor", "test", "", undefined])(
    "그 밖의 클라이언트와 이름 없음(%j)은 기본 상한을 쓴다",
    (clientName) => {
      expect(waitMaxSecondsFor(clientName, 45)).toBe(45);
      expect(waitMaxSecondsFor(clientName, 30)).toBe(30);
      expect(waitMaxSecondsFor(clientName, 300)).toBe(300);
    },
  );
});

describe("MCP wait·gather의 클라이언트별 대기 상한", () => {
  beforeEach(() => {
    vi.stubEnv("VOCALOID_WAIT_MAX_SECONDS", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["claude-ai", 200],
    ["claude-code", 200],
    ["Claude Desktop", 200],
    ["Anthropic-App", 200],
    ["openai-mcp", 45],
    ["chatgpt", 45],
    ["", 45],
  ])("wait: clientInfo.name=%j이면 생략 시 timeout_seconds=%i", async (clientName, expected) => {
    const { engine } = makeTestEngine();
    const clock = new FakeClock();
    const { call } = await connectAs(engine, clientName, { clock, waitPollMs: 250 });
    const id = await startRunningJob(engine);

    const res = await call("wait", { job_ids: [id] });
    expect(res).toMatchObject({
      isError: false,
      data: { timed_out: true, timeout_seconds: expected, still_running: [id] },
    });
    expect(clock.now()).toBe(expected * 1000);
  });

  it.each([
    ["claude-ai", 200],
    ["claude-code", 200],
    ["Anthropic-App", 200],
    ["openai-mcp", 45],
    ["", 45],
  ])("gather: clientInfo.name=%j이면 생략 시 timeout_seconds=%i", async (clientName, expected) => {
    const { engine } = makeTestEngine();
    const clock = new FakeClock();
    const { call } = await connectAs(engine, clientName, { clock, waitPollMs: 250 });
    const id = await startRunningJob(engine);

    const res = await call("gather", { job_ids: [id] });
    expect(res).toMatchObject({
      isError: false,
      data: { complete: false, timeout_seconds: expected, still_running: [id] },
    });
    expect(clock.now()).toBe(expected * 1000);
  });

  it.each([
    ["wait", "claude-ai", 120, 120],
    ["wait", "claude-ai", 250, 200],
    ["wait", "openai-mcp", 20, 20],
    ["wait", "openai-mcp", 120, 45],
    ["gather", "claude-code", 120, 120],
    ["gather", "claude-code", 250, 200],
    ["gather", "openai-mcp", 20, 20],
    ["gather", "openai-mcp", 120, 45],
  ] as const)(
    "%s(%s): timeout_seconds=%i 요청은 상한과 작은 값(%i)을 쓴다",
    async (tool, clientName, requested, used) => {
      const { engine } = makeTestEngine();
      const clock = new FakeClock();
      const { call } = await connectAs(engine, clientName, { clock, waitPollMs: 250 });
      const id = await startRunningJob(engine);

      const res = await call(tool, { job_ids: [id], timeout_seconds: requested });
      expect(res).toMatchObject({
        isError: false,
        data: { timeout_seconds: used, still_running: [id] },
      });
      expect(clock.now()).toBe(used * 1000);
    },
  );

  it.each([
    ["30", "openai-mcp", 30],
    ["30", "", 30],
    ["30", "claude-ai", 200],
    ["300", "openai-mcp", 300],
    ["300", "claude-ai", 200],
  ])(
    "VOCALOID_WAIT_MAX_SECONDS=%s이면 %j의 상한은 %i초다(Claude는 항상 200초)",
    async (envValue, clientName, expected) => {
      vi.stubEnv("VOCALOID_WAIT_MAX_SECONDS", envValue);
      const { engine } = makeTestEngine();
      const clock = new FakeClock();
      const { call } = await connectAs(engine, clientName, { clock, waitPollMs: 250 });
      const id = await startRunningJob(engine);

      const waited = await call("wait", { job_ids: [id] });
      expect(waited.data?.timeout_seconds).toBe(expected);
      expect(clock.now()).toBe(expected * 1000);
    },
  );

  it.each([
    ["wait", "claude-ai", undefined, 5],
    ["wait", "claude-code", 120, 5],
    ["wait", "claude-ai", 2, 2],
    ["wait", "openai-mcp", undefined, 5],
    ["gather", "claude-ai", undefined, 5],
    ["gather", "claude-code", 120, 5],
    ["gather", "claude-ai", 2, 2],
    ["gather", "openai-mcp", undefined, 5],
  ] as const)(
    "ServerOptions.waitMaxSeconds(5)는 %s(%s, requested=%j)에서도 우선해 %i초다",
    async (tool, clientName, requested, used) => {
      const { engine } = makeTestEngine();
      const clock = new FakeClock();
      const { call } = await connectAs(engine, clientName, {
        clock,
        waitPollMs: 250,
        waitMaxSeconds: 5,
      });
      const id = await startRunningJob(engine);

      const args: Record<string, unknown> = { job_ids: [id] };
      if (requested !== undefined) args.timeout_seconds = requested;
      const res = await call(tool, args);
      expect(res).toMatchObject({
        isError: false,
        data: { timeout_seconds: used, still_running: [id] },
      });
      expect(clock.now()).toBe(used * 1000);
    },
  );

  it("2026-07-28 요청의 _meta clientInfo를 읽고, 없으면 45초를 쓴다", async () => {
    for (const [clientInfo, expected] of [
      [{ name: "claude-ai", version: "1.0.0" }, 200],
      [{ name: "openai-mcp", version: "1.0.0" }, 45],
      [undefined, 45],
    ] as const) {
      const { engine } = makeTestEngine();
      const clock = new FakeClock();
      const callModern = await createModernHttpCaller(engine, { clock, waitPollMs: 250 });
      const id = await startRunningJob(engine);

      const res = await callModern("wait", { job_ids: [id] }, clientInfo);
      expect(res).toMatchObject({
        isError: false,
        data: { timed_out: true, timeout_seconds: expected, still_running: [id] },
      });
      expect(clock.now()).toBe(expected * 1000);
    }

    // gather도 같은 2026-07-28 _meta 규칙을 따른다.
    const { engine } = makeTestEngine();
    const clock = new FakeClock();
    const callModern = await createModernHttpCaller(engine, { clock, waitPollMs: 250 });
    const id = await startRunningJob(engine);
    const gathered = await callModern(
      "gather",
      { job_ids: [id] },
      { name: "claude-ai", version: "1.0.0" },
    );
    expect(gathered).toMatchObject({
      isError: false,
      data: { complete: false, timeout_seconds: 200 },
    });
    expect(clock.now()).toBe(200_000);

    // ServerOptions.waitMaxSeconds는 2026-07-28 claude-ai 요청에도 우선한다.
    const { engine: cappedEngine } = makeTestEngine();
    const cappedClock = new FakeClock();
    const callCapped = await createModernHttpCaller(cappedEngine, {
      clock: cappedClock,
      waitPollMs: 250,
      waitMaxSeconds: 7,
    });
    const cappedId = await startRunningJob(cappedEngine);
    const capped = await callCapped(
      "wait",
      { job_ids: [cappedId] },
      { name: "claude-ai", version: "1.0.0" },
    );
    expect(capped).toMatchObject({
      isError: false,
      data: { timed_out: true, timeout_seconds: 7 },
    });
    expect(cappedClock.now()).toBe(7000);
  });

  it("wait와 gather 설명에 Claude 200초와 그 밖 45초 상한이 함께 적혀 있다", async () => {
    const { engine } = makeTestEngine();
    const { client } = await connectAs(engine, "inspector");
    const { tools } = await client.listTools();
    for (const name of ["wait", "gather"]) {
      const desc = tools.find((t) => t.name === name)?.description ?? "";
      expect(desc, name).toMatch(/claude/i);
      expect(desc, name).toContain("200");
      expect(desc, name).toContain("45");
    }
  });
});

// ============================================================================
// 2. 세 드라이버의 usageReader (실측 fixture + 누계/중복 무시 + 상태 격리)
// ============================================================================

describe("세 드라이버의 usageReader", () => {
  async function driverFor(provider: "gemini" | "codex" | "claude"): Promise<WorkerDriver> {
    const home = await realpath(await temporaryDir());
    const found = createDrivers(home).find((d) => d.provider === provider);
    if (!found) throw new Error(`driver not found: ${provider}`);
    expect(found.usageReader, `${provider}.usageReader`).toBeTypeOf("function");
    return found;
  }

  function codexUsageLine(
    threadId: string,
    total: {
      inputTokens: number;
      cachedInputTokens: number;
      cacheWriteInputTokens: number;
      outputTokens: number;
      reasoningOutputTokens?: number;
    },
    last = {
      inputTokens: 99999,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 99999,
      outputTokens: 99999,
      reasoningOutputTokens: 0,
    },
  ) {
    return JSON.stringify({
      method: "thread/tokenUsage/updated",
      params: {
        threadId,
        tokenUsage: {
          total: {
            totalTokens: total.inputTokens + total.outputTokens,
            reasoningOutputTokens: 0,
            ...total,
          },
          last: {
            totalTokens: last.inputTokens + last.outputTokens,
            ...last,
          },
        },
      },
    });
  }

  it("gemini(agy): agy.jsonl의 step_update usage만 더하고 누계 result.usage는 세지 않는다", async () => {
    const driver = await driverFor("gemini");
    const readLine = driver.usageReader();
    const lines = await readFixtureLines("agy.jsonl");
    expect(lines).toHaveLength(AGY_LINE_USAGES.length);

    const parsed = lines.map((line) => readLine(line));
    expect(parsed).toEqual(AGY_LINE_USAGES);
    // result 줄(17, 26번째)은 반드시 null이어야 한다.
    expect(parsed[16]).toBeNull();
    expect(parsed[25]).toBeNull();
    expect(sumUsage(parsed)).toEqual(AGY_TOTAL);
  });

  it("gemini(agy): result.usage 단독 줄이나 usage 없는 step_update는 null이다", async () => {
    const driver = await driverFor("gemini");
    const readLine = driver.usageReader();

    const resultOnly = JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        usage: {
          input_tokens: 5000,
          output_tokens: 500,
          thinking_tokens: 100,
          cache_read_tokens: 20000,
          total_tokens: 5500,
        },
      },
    });
    const stepWithoutUsage = JSON.stringify({
      event: "step_update",
      step_update: { step_index: 0, state: "DONE", step_type: "user_input" },
    });

    expect(readLine(resultOnly)).toBeNull();
    expect(readLine(stepWithoutUsage)).toBeNull();
  });

  it("codex: codex.jsonl의 같은 total 반복은 무시하고 증가분만 센다", async () => {
    const driver = await driverFor("codex");
    const readLine = driver.usageReader();
    const lines = await readFixtureLines("codex.jsonl");
    expect(lines).toHaveLength(CODEX_LINE_USAGES.length);

    const parsed = lines.map((line) => readLine(line));
    expect(parsed).toEqual(CODEX_LINE_USAGES);
    // 4·6번째 줄(같은 total 반복)은 null이다.
    expect(parsed[3]).toBeNull();
    expect(parsed[5]).toBeNull();
    expect(sumUsage(parsed)).toEqual(CODEX_TOTAL);
  });

  it("codex: last가 아니라 같은 threadId의 total 차이를 세고 cacheWrite·reasoning을 맞게 처리한다", async () => {
    const driver = await driverFor("codex");
    const readLine = driver.usageReader();

    const first = codexUsageLine("thr-1", {
      inputTokens: 1000,
      cachedInputTokens: 400,
      cacheWriteInputTokens: 150,
      outputTokens: 200,
      reasoningOutputTokens: 50,
    });
    const sameTotal = codexUsageLine("thr-1", {
      inputTokens: 1000,
      cachedInputTokens: 400,
      cacheWriteInputTokens: 150,
      outputTokens: 200,
      reasoningOutputTokens: 50,
    });
    const next = codexUsageLine("thr-1", {
      inputTokens: 1500,
      cachedInputTokens: 700,
      cacheWriteInputTokens: 200,
      outputTokens: 260,
      reasoningOutputTokens: 80,
    });

    expect(readLine(first)).toEqual({
      input: 600,
      cacheRead: 400,
      cacheWrite: 150,
      output: 200,
    });
    // last에 큰 값이 들어 있어도 total이 같으면 null이다.
    expect(readLine(sameTotal)).toBeNull();
    // (1500 - 700) - (1000 - 400) = 200
    expect(readLine(next)).toEqual({
      input: 200,
      cacheRead: 300,
      cacheWrite: 50,
      output: 60,
    });
  });

  it("codex: total이 앞 값보다 작아지면 새 대화로 보고 그 total을 그대로 센다", async () => {
    const driver = await driverFor("codex");
    const readLine = driver.usageReader();

    const beforeReset = codexUsageLine("thr-1", {
      inputTokens: 1000,
      cachedInputTokens: 400,
      cacheWriteInputTokens: 50,
      outputTokens: 200,
    });
    const afterReset = codexUsageLine("thr-1", {
      inputTokens: 300,
      cachedInputTokens: 100,
      cacheWriteInputTokens: 10,
      outputTokens: 40,
    });

    expect(readLine(beforeReset)).toEqual({
      input: 600,
      cacheRead: 400,
      cacheWrite: 50,
      output: 200,
    });
    expect(readLine(afterReset)).toEqual({
      input: 200,
      cacheRead: 100,
      cacheWrite: 10,
      output: 40,
    });
  });

  it("codex: 서로 다른 threadId는 독립적으로 앞 total을 기억한다", async () => {
    const driver = await driverFor("codex");
    const readLine = driver.usageReader();

    const total1 = {
      inputTokens: 1000,
      cachedInputTokens: 400,
      cacheWriteInputTokens: 0,
      outputTokens: 50,
    };
    const total2 = {
      inputTokens: 1400,
      cachedInputTokens: 700,
      cacheWriteInputTokens: 0,
      outputTokens: 80,
    };

    expect(readLine(codexUsageLine("thr-A", total1))).toEqual({
      input: 600,
      cacheRead: 400,
      cacheWrite: 0,
      output: 50,
    });
    // 다른 threadId에서 같은 total이 와도 중복으로 버리지 않는다.
    expect(readLine(codexUsageLine("thr-B", total1))).toEqual({
      input: 600,
      cacheRead: 400,
      cacheWrite: 0,
      output: 50,
    });
    // thr-A의 같은 total 반복은 null이다.
    expect(readLine(codexUsageLine("thr-A", total1))).toBeNull();
    // thr-A가 늘어나면 thr-A의 앞 값과의 차이를 센다.
    expect(readLine(codexUsageLine("thr-A", total2))).toEqual({
      input: 100,
      cacheRead: 300,
      cacheWrite: 0,
      output: 30,
    });
  });

  it("codex: 새로 만든 usageReader는 이전 해석기의 상태를 공유하지 않는다", async () => {
    const driver = await driverFor("codex");
    const line = codexUsageLine("thr-shared", {
      inputTokens: 1000,
      cachedInputTokens: 400,
      cacheWriteInputTokens: 20,
      outputTokens: 50,
    });
    const expected: TokenUsage = { input: 600, cacheRead: 400, cacheWrite: 20, output: 50 };

    const firstReader = driver.usageReader();
    expect(firstReader(line)).toEqual(expected);
    expect(firstReader(line)).toBeNull();

    // 새 해석기는 첫 줄부터 다시 센다.
    const secondReader = driver.usageReader();
    expect(secondReader(line)).toEqual(expected);
    expect(secondReader(line)).toBeNull();
  });

  it("claude: claude.jsonl의 model_usage_since_last_result만 더한다(assistant·누계·최상위 usage 무시)", async () => {
    const driver = await driverFor("claude");
    const readLine = driver.usageReader();
    const lines = await readFixtureLines("claude.jsonl");
    expect(lines).toHaveLength(CLAUDE_LINE_USAGES.length);

    const parsed = lines.map((line) => readLine(line));
    expect(parsed).toEqual(CLAUDE_LINE_USAGES);
    expect(sumUsage(parsed)).toEqual(CLAUDE_TOTAL);
  });

  it("claude: model_usage_since_last_result에 모델이 여러 개면 모두 더한다", async () => {
    const driver = await driverFor("claude");
    const readLine = driver.usageReader();
    const line = JSON.stringify({
      type: "result",
      usage: {
        input_tokens: 1,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 3,
        output_tokens: 4,
      },
      modelUsage: {
        "claude-sonnet-5": {
          inputTokens: 9999,
          cacheReadInputTokens: 9999,
          cacheCreationInputTokens: 9999,
          outputTokens: 9999,
        },
      },
      model_usage_since_last_result: {
        "claude-sonnet-5": {
          inputTokens: 100,
          cacheReadInputTokens: 2000,
          cacheCreationInputTokens: 300,
          outputTokens: 40,
        },
        "claude-haiku-5-5": {
          inputTokens: 25,
          cacheReadInputTokens: 500,
          cacheCreationInputTokens: 75,
          outputTokens: 15,
        },
      },
    });
    expect(readLine(line)).toEqual({
      input: 125,
      cacheRead: 2500,
      cacheWrite: 375,
      output: 55,
    });
  });

  it.each(["gemini", "codex", "claude"] as const)(
    "%s: 빈 줄, 깨진 JSON, 원시값, 사용량 없는 객체에서 던지지 않고 null을 돌려준다",
    async (provider) => {
      const driver = await driverFor(provider);
      const readLine = driver.usageReader();
      const inputs = [
        "",
        "   ",
        "{broken json",
        "not json at all",
        "null",
        "[]",
        "123",
        '"hello"',
        "{}",
        '{"event":"step_update"}',
        '{"event":"step_update","step_update":{}}',
        '{"event":"result"}',
        '{"event":"result","result":{}}',
        '{"method":"thread/tokenUsage/updated"}',
        '{"method":"thread/tokenUsage/updated","params":{}}',
        '{"type":"result"}',
      ];
      for (const line of inputs) {
        expect(() => readLine(line)).not.toThrow();
        expect(readLine(line), line).toBeNull();
      }
    },
  );
});

// ============================================================================
// 3. LocalEngine.usage: 임시 폴더 작업 기록(job.json, state.json, events.jsonl)
// ============================================================================

describe("LocalEngine.usage", () => {
  async function setupStore(driversOverride?: WorkerDriver[]) {
    const root = await realpath(await temporaryDir());
    const cwd = join(root, "project");
    const home = join(root, "company");
    await mkdir(cwd);
    await mkdir(home);
    const store = new JobStore(home);
    const drivers = driversOverride ?? createDrivers(home);
    const engine = new LocalEngine({ store, drivers, spawnRunner: vi.fn() });

    async function seedJob(options: {
      provider: string;
      model?: string | null;
      createdAt: string;
      updatedAt?: string;
      events?: string | null;
    }) {
      const job: JobRecord = {
        id: `vc-${randomUUID()}`,
        provider: options.provider,
        cwd,
        grants: { folders: [], domains: [] },
        model: options.model ?? null,
        thinking: null,
        mode: "auto",
        systemPrompt: null,
        title: null,
        cliVersion: "1.0.0",
        createdAt: options.createdAt,
      };
      await store.create(job, "지시");
      await store.writeState(job.id, {
        ...initialState(job),
        state: "done",
        updatedAt: options.updatedAt ?? options.createdAt,
      });
      if (options.events !== null && options.events !== undefined) {
        await writeFile(join(store.dir(job.id), "events.jsonl"), options.events, "utf8");
      }
      return job.id;
    }

    return { root, cwd, home, store, engine, seedJob };
  }

  it("공급자·모델별로 사용량을 묶고 model이 없으면 null로 묶는다", async () => {
    const f = await setupStore();
    const agyRaw = await readFile(join(FIXTURE_DIR, "agy.jsonl"), "utf8");
    const codexRaw = await readFile(join(FIXTURE_DIR, "codex.jsonl"), "utf8");
    const claudeRaw = await readFile(join(FIXTURE_DIR, "claude.jsonl"), "utf8");

    const since = new Date("2026-12-17T00:00:00.000Z");
    const t = "2026-12-17T02:00:00.000Z";

    // gemini + null 두 건, codex + gpt-6.2-sol 두 건(같은 threadId라도 작업마다 새 해석기)을 묶는다.
    await f.seedJob({ provider: "gemini", model: null, createdAt: t, events: agyRaw });
    await f.seedJob({ provider: "gemini", model: null, createdAt: t, events: agyRaw });
    await f.seedJob({
      provider: "gemini",
      model: "gemini-4-neon-high",
      createdAt: t,
      events: agyRaw,
    });
    await f.seedJob({ provider: "codex", model: "gpt-6.2-sol", createdAt: t, events: codexRaw });
    await f.seedJob({ provider: "codex", model: "gpt-6.2-sol", createdAt: t, events: codexRaw });
    await f.seedJob({
      provider: "claude",
      model: "claude-haiku-5-5",
      createdAt: t,
      events: claudeRaw,
    });

    const report = await f.engine.usage({ since });
    expect(report.since).toBe(since.toISOString());
    expect(report.unknown).toEqual([]);
    expect(report.groups).toHaveLength(4);
    expect(report.groups).toEqual(
      expect.arrayContaining([
        {
          provider: "gemini",
          model: null,
          jobs: 2,
          usage: {
            input: AGY_TOTAL.input * 2,
            cacheRead: AGY_TOTAL.cacheRead * 2,
            cacheWrite: AGY_TOTAL.cacheWrite * 2,
            output: AGY_TOTAL.output * 2,
          },
        },
        {
          provider: "gemini",
          model: "gemini-4-neon-high",
          jobs: 1,
          usage: AGY_TOTAL,
        },
        {
          provider: "codex",
          model: "gpt-6.2-sol",
          jobs: 2,
          usage: {
            input: CODEX_TOTAL.input * 2,
            cacheRead: CODEX_TOTAL.cacheRead * 2,
            cacheWrite: CODEX_TOTAL.cacheWrite * 2,
            output: CODEX_TOTAL.output * 2,
          },
        },
        {
          provider: "claude",
          model: "claude-haiku-5-5",
          jobs: 1,
          usage: CLAUDE_TOTAL,
        },
      ]),
    );
  });

  it("since와 같거나 뒤에 만들어졌거나 바뀐 일만 센다", async () => {
    const f = await setupStore();
    const agyRaw = await readFile(join(FIXTURE_DIR, "agy.jsonl"), "utf8");
    const codexRaw = await readFile(join(FIXTURE_DIR, "codex.jsonl"), "utf8");
    const claudeRaw = await readFile(join(FIXTURE_DIR, "claude.jsonl"), "utf8");

    const since = new Date("2026-12-17T06:00:00.000Z");

    // 1) createdAt·updatedAt 모두 since 이전 -> 제외
    await f.seedJob({
      provider: "gemini",
      model: "old-model",
      createdAt: "2026-12-16T01:00:00.000Z",
      updatedAt: "2026-12-17T05:59:59.999Z",
      events: agyRaw,
    });
    // 2) createdAt은 이전이지만 updatedAt이 since와 정확히 같음 -> 포함
    await f.seedJob({
      provider: "gemini",
      model: "exact-updated",
      createdAt: "2026-12-16T01:00:00.000Z",
      updatedAt: "2026-12-17T06:00:00.000Z",
      events: agyRaw,
    });
    // 3) createdAt이 since와 정확히 같음 -> 포함
    await f.seedJob({
      provider: "codex",
      model: "exact-created",
      createdAt: "2026-12-17T06:00:00.000Z",
      updatedAt: "2026-12-17T06:00:00.000Z",
      events: codexRaw,
    });
    // 4) createdAt은 이전이지만 updatedAt이 since 이후 -> 포함
    await f.seedJob({
      provider: "codex",
      model: "updated-after",
      createdAt: "2026-12-16T01:00:00.000Z",
      updatedAt: "2026-12-17T06:01:00.000Z",
      events: codexRaw,
    });
    // 5) createdAt·updatedAt 모두 since 이후 -> 포함
    await f.seedJob({
      provider: "claude",
      model: "created-after",
      createdAt: "2026-12-17T07:00:00.000Z",
      updatedAt: "2026-12-17T07:05:00.000Z",
      events: claudeRaw,
    });

    const report = await f.engine.usage({ since });
    expect(report.since).toBe(since.toISOString());
    expect(report.unknown).toEqual([]);
    expect(report.groups).toHaveLength(4);
    expect(report.groups).toEqual(
      expect.arrayContaining([
        { provider: "gemini", model: "exact-updated", jobs: 1, usage: AGY_TOTAL },
        { provider: "codex", model: "exact-created", jobs: 1, usage: CODEX_TOTAL },
        { provider: "codex", model: "updated-after", jobs: 1, usage: CODEX_TOTAL },
        { provider: "claude", model: "created-after", jobs: 1, usage: CLAUDE_TOTAL },
      ]),
    );
  });

  it("jobIds를 주면 since보다 먼저 보고, 없는 ID와 잘못된 ID는 unknown에 담는다", async () => {
    const f = await setupStore();
    const agyRaw = await readFile(join(FIXTURE_DIR, "agy.jsonl"), "utf8");
    const codexRaw = await readFile(join(FIXTURE_DIR, "codex.jsonl"), "utf8");

    const since = new Date("2026-12-17T06:00:00.000Z");
    const oldId = await f.seedJob({
      provider: "gemini",
      model: "ancient",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T01:00:00.000Z",
      events: agyRaw,
    });
    // since 이후이지만 jobIds에 없으므로 제외돼야 한다.
    await f.seedJob({
      provider: "codex",
      model: "recent",
      createdAt: "2026-12-17T07:00:00.000Z",
      events: codexRaw,
    });

    const missingUuid = "vc-00000000-0000-4000-8000-000000000000";
    const malformed = "../outside";
    const report = await f.engine.usage({ since, jobIds: [oldId, missingUuid, malformed] });
    expect(report.since).toBe(since.toISOString());
    expect(report.groups).toEqual([
      { provider: "gemini", model: "ancient", jobs: 1, usage: AGY_TOTAL },
    ]);
    expect(report.unknown).toHaveLength(2);
    expect(report.unknown).toEqual(expect.arrayContaining([missingUuid, malformed]));
  });

  it("기록이 없거나 깨진 작업 폴더, 모르는 공급자는 건너뛰고 정상 일만 센다", async () => {
    const f = await setupStore();
    const codexRaw = await readFile(join(FIXTURE_DIR, "codex.jsonl"), "utf8");
    const since = new Date("2026-12-17T00:00:00.000Z");
    const t = "2026-12-17T02:00:00.000Z";

    // 정상 일
    await f.seedJob({ provider: "codex", model: "gpt-6.2-sol", createdAt: t, events: codexRaw });
    // 등록되지 않은 공급자
    await f.seedJob({ provider: "unknown-cli", model: "x", createdAt: t, events: "{}\n" });
    // job.json이 깨진 폴더
    const brokenId = `vc-${randomUUID()}`;
    await mkdir(f.store.dir(brokenId), { recursive: true });
    await writeFile(join(f.store.dir(brokenId), "job.json"), "{broken json", "utf8");

    const report = await f.engine.usage({ since });
    expect(report.unknown).toEqual([]);
    expect(report.groups).toEqual([
      { provider: "codex", model: "gpt-6.2-sol", jobs: 1, usage: CODEX_TOTAL },
    ]);
  });

  it("작업이 하나도 없으면 빈 groups와 빈 unknown을 돌려준다", async () => {
    const f = await setupStore();
    const since = new Date("2026-12-17T00:00:00.000Z");
    expect(await f.engine.usage({ since })).toEqual({
      since: since.toISOString(),
      groups: [],
      unknown: [],
    });
  });

  it("공통 코드는 공급자 이름으로 분기하지 않고 작업마다 새 usageReader를 만든다", async () => {
    const readerCreations = vi.fn();
    const customDriver: WorkerDriver = {
      provider: "custom-worker",
      liveSteer: false,
      check: async () => ({ ok: true, version: "1.0.0" }),
      checkMode: () => ({ ok: true, mode: "auto" }),
      checkWorkspace: async () => null,
      checkGrants: async () => null,
      runTurn: vi.fn<WorkerDriver["runTurn"]>(),
      usageReader() {
        readerCreations();
        // 같은 해석기 안에서는 같은 값을 중복으로 세지 않는다.
        const seen = new Set<string>();
        return (line: string): TokenUsage | null => {
          if (!line.startsWith("CUSTOM:")) return null;
          if (seen.has(line)) return null;
          seen.add(line);
          const n = Number(line.slice("CUSTOM:".length));
          return Number.isFinite(n) ? { input: n, cacheRead: 1, cacheWrite: 2, output: 3 } : null;
        };
      },
    };
    const f = await setupStore([customDriver]);
    const since = new Date("2026-12-17T00:00:00.000Z");
    const events = "noise\nCUSTOM:10\nCUSTOM:10\nCUSTOM:25\n";
    await f.seedJob({
      provider: "custom-worker",
      model: "custom-1",
      createdAt: "2026-12-17T01:00:00.000Z",
      events,
    });
    await f.seedJob({
      provider: "custom-worker",
      model: "custom-1",
      createdAt: "2026-12-17T01:05:00.000Z",
      events,
    });

    const report = await f.engine.usage({ since });
    expect(readerCreations).toHaveBeenCalledTimes(2);
    expect(report).toEqual({
      since: since.toISOString(),
      groups: [
        {
          provider: "custom-worker",
          model: "custom-1",
          jobs: 2,
          usage: { input: 70, cacheRead: 4, cacheWrite: 8, output: 12 },
        },
      ],
      unknown: [],
    });
  });
});

// ============================================================================
// 4. MCP usage 도구: 입력 검증, 출력 snake_case, 설명, readOnlyHint
// ============================================================================

describe("MCP usage 도구", () => {
  const FIXED_NOW = "2026-12-17T12:00:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(FIXED_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("usage 도구가 readOnlyHint=true로 등록되고 설명에 토큰 수·구독 한도 안내가 있다", async () => {
    const { engine } = makeTestEngine();
    const { client } = await connectAs(engine, "m10-test");
    const { tools } = await client.listTools();
    const usageTool = tools.find((t) => t.name === "usage");
    expect(usageTool).toBeDefined();
    expect(usageTool?.annotations?.readOnlyHint).toBe(true);
    expect(usageTool?.description).toContain("토큰 수");
    expect(usageTool?.description).toContain("구독 한도");
  });

  it("입력을 비우면 기본 hours=24로 since를 계산해 엔진을 부른다", async () => {
    const f = makeTestEngine();
    const { call } = await connectAs(f.engine, "m10-test");

    const res = await call("usage", {});
    expect(res.isError).toBe(false);
    expect(f.usageCalls).toHaveLength(1);
    expect(f.usageCalls[0]?.since.toISOString()).toBe("2026-12-16T12:00:00.000Z");
    expect(f.usageCalls[0]?.jobIds).toBeUndefined();
  });

  it.each([
    [1, "2026-12-17T11:00:00.000Z"],
    [720, new Date(Date.parse(FIXED_NOW) - 720 * 3600_000).toISOString()],
  ])("hours=%i(경계 포함)을 받아 since=%s로 전달한다", async (hours, expectedSince) => {
    const f = makeTestEngine();
    const { call } = await connectAs(f.engine, "m10-test");

    const res = await call("usage", { hours });
    expect(res.isError).toBe(false);
    expect(f.usageCalls).toHaveLength(1);
    expect(f.usageCalls[0]?.since.toISOString()).toBe(expectedSince);
    expect(f.usageCalls[0]?.jobIds).toBeUndefined();
  });

  it.each([
    ["hours=0", { hours: 0 }],
    ["hours=-1", { hours: -1 }],
    ["hours=721(최대 720 초과)", { hours: 721 }],
    ["hours가 문자열", { hours: "24" }],
    ["job_ids 빈 배열", { job_ids: [] }],
    ["job_ids 51개(최대 50 초과)", { job_ids: Array.from({ length: 51 }, (_, i) => `vc-${i}`) }],
    ["job_ids가 배열이 아님", { job_ids: "vc-1" }],
  ])("잘못된 입력(%s)은 엔진을 부르기 전에 거절한다", async (_label, args) => {
    const f = makeTestEngine();
    const { call } = await connectAs(f.engine, "m10-test");

    const res = await call("usage", args);
    expect(res.isError).toBe(true);
    expect(f.usageCalls).toHaveLength(0);
  });

  it("job_ids 50개 경계값을 받고 그대로 엔진에 전달한다", async () => {
    const f = makeTestEngine();
    const { call } = await connectAs(f.engine, "m10-test");
    const ids = Array.from({ length: 50 }, (_, i) => `vc-job-${i}`);

    const res = await call("usage", { job_ids: ids });
    expect(res.isError).toBe(false);
    expect(f.usageCalls).toHaveLength(1);
    expect(f.usageCalls[0]?.jobIds).toEqual(ids);
  });

  it("hours와 job_ids를 둘 다 주면 job_ids를 쓴다(LocalEngine 종단 확인)", async () => {
    const root = await realpath(await temporaryDir());
    const cwd = join(root, "project");
    const home = join(root, "company");
    await mkdir(cwd);
    await mkdir(home);
    const store = new JobStore(home);
    const engine = new LocalEngine({ store, drivers: createDrivers(home), spawnRunner: vi.fn() });
    const agyRaw = await readFile(join(FIXTURE_DIR, "agy.jsonl"), "utf8");
    const codexRaw = await readFile(join(FIXTURE_DIR, "codex.jsonl"), "utf8");

    const oldJob: JobRecord = {
      id: `vc-${randomUUID()}`,
      provider: "gemini",
      cwd,
      grants: { folders: [], domains: [] },
      model: "old-gemini",
      thinking: null,
      mode: "sandbox",
      systemPrompt: null,
      title: null,
      cliVersion: "1.0.0",
      createdAt: "2026-12-10T00:00:00.000Z",
    };
    await store.create(oldJob, "옛 일");
    await store.writeState(oldJob.id, {
      ...initialState(oldJob),
      state: "done",
      updatedAt: "2026-12-10T00:10:00.000Z",
    });
    await writeFile(join(store.dir(oldJob.id), "events.jsonl"), agyRaw, "utf8");

    const recentJob: JobRecord = {
      id: `vc-${randomUUID()}`,
      provider: "codex",
      cwd,
      grants: { folders: [], domains: [] },
      model: "recent-codex",
      thinking: null,
      mode: "auto",
      systemPrompt: null,
      title: null,
      cliVersion: "1.0.0",
      createdAt: "2026-12-17T11:50:00.000Z",
    };
    await store.create(recentJob, "최근 일");
    await store.writeState(recentJob.id, {
      ...initialState(recentJob),
      state: "done",
      updatedAt: "2026-12-17T11:55:00.000Z",
    });
    await writeFile(join(store.dir(recentJob.id), "events.jsonl"), codexRaw, "utf8");

    const { call } = await connectAs(engine, "m10-test");
    const res = await call("usage", { hours: 1, job_ids: [oldJob.id, "vc-missing"] });
    expect(res).toEqual({
      isError: false,
      data: {
        since: expect.any(String),
        groups: [
          {
            provider: "gemini",
            model: "old-gemini",
            jobs: 1,
            usage: {
              input: AGY_TOTAL.input,
              cache_read: AGY_TOTAL.cacheRead,
              cache_write: AGY_TOTAL.cacheWrite,
              output: AGY_TOTAL.output,
            },
          },
        ],
        unknown: ["vc-missing"],
      },
    });
  });

  it("출력은 since, groups(snake_case: cache_read, cache_write), unknown을 돌려준다", async () => {
    const f = makeTestEngine();
    f.setUsageReport({
      since: "2026-12-16T12:00:00.000Z",
      groups: [
        {
          provider: "gemini",
          model: "gemini-4-neon-high",
          jobs: 2,
          usage: { input: 100, cacheRead: 200, cacheWrite: 30, output: 40 },
        },
        {
          provider: "claude",
          model: null,
          jobs: 1,
          usage: { input: 10, cacheRead: 20, cacheWrite: 5, output: 6 },
        },
      ],
      unknown: ["vc-absent"],
    });
    const { call } = await connectAs(f.engine, "m10-test");

    const res = await call("usage", { job_ids: ["vc-1", "vc-absent"] });
    expect(res).toEqual({
      isError: false,
      data: {
        since: "2026-12-16T12:00:00.000Z",
        groups: [
          {
            provider: "gemini",
            model: "gemini-4-neon-high",
            jobs: 2,
            usage: { input: 100, cache_read: 200, cache_write: 30, output: 40 },
          },
          {
            provider: "claude",
            model: null,
            jobs: 1,
            usage: { input: 10, cache_read: 20, cache_write: 5, output: 6 },
          },
        ],
        unknown: ["vc-absent"],
      },
    });
    // camelCase 키가 섞여 나가지 않는다.
    const serialized = JSON.stringify(res.data);
    expect(serialized).not.toContain("cacheRead");
    expect(serialized).not.toContain("cacheWrite");
  });

  it("엔진이 꺼져 있으면 engine_unavailable 오류를 돌려준다", async () => {
    const f = makeTestEngine();
    f.engine.available = false;
    const { call } = await connectAs(f.engine, "m10-test");

    const res = await call("usage", {});
    expect(res).toMatchObject({
      isError: true,
      data: { error: "engine_unavailable" },
    });
  });
});
