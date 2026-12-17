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
  null, // init
  null, // step_update
  { input: 54609, cacheRead: 314392, cacheWrite: 0, output: 6765 }, // result 1
  null, // init
  { input: 74676, cacheRead: 582010, cacheWrite: 0, output: 12514 }, // result 2
  null, // 깨진 줄
];
const AGY_TOTAL: TokenUsage = {
  input: 129285,
  cacheRead: 896402,
  cacheWrite: 0,
  output: 19279,
};

const CODEX_LINE_USAGES: (TokenUsage | null)[] = [
  null, // turn/started
  { input: 2383, cacheRead: 10368, cacheWrite: 0, output: 76 }, // tokenUsage 1 (12751 - 10368)
  { input: 138, cacheRead: 12748, cacheWrite: 0, output: 5 }, // tokenUsage 2 (12886 - 12748)
  null, // turn/completed
  null, // 깨진 줄
];
const CODEX_TOTAL: TokenUsage = {
  input: 2521,
  cacheRead: 23116,
  cacheWrite: 0,
  output: 81,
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
  });

  it.each(["openai-mcp", "chatgpt", "codex", "cursor", "test", "", undefined])(
    "그 밖의 클라이언트와 이름 없음(%j)은 기본 상한을 쓴다",
    (clientName) => {
      expect(waitMaxSecondsFor(clientName, 45)).toBe(45);
      expect(waitMaxSecondsFor(clientName, 30)).toBe(30);
      expect(waitMaxSecondsFor(clientName, 90)).toBe(90);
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

  it("VOCALOID_WAIT_MAX_SECONDS는 비-Claude 클라이언트에 적용되고 Claude는 200초다", async () => {
    vi.stubEnv("VOCALOID_WAIT_MAX_SECONDS", "30");

    for (const [clientName, expected] of [
      ["openai-mcp", 30],
      ["", 30],
      ["claude-ai", 200],
    ] as const) {
      const { engine } = makeTestEngine();
      const clock = new FakeClock();
      const { call } = await connectAs(engine, clientName, { clock, waitPollMs: 250 });
      const id = await startRunningJob(engine);

      const waited = await call("wait", { job_ids: [id] });
      expect(waited.data?.timeout_seconds).toBe(expected);
      expect(clock.now()).toBe(expected * 1000);
    }
  });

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
// 2. 세 드라이버의 usageFromLine (실측 fixture + 깨진 줄/사용량 없는 줄)
// ============================================================================

describe("세 드라이버의 usageFromLine", () => {
  async function usageParserFor(
    provider: "gemini" | "codex" | "claude",
  ): Promise<(line: string) => TokenUsage | null> {
    const home = await realpath(await temporaryDir());
    const found = createDrivers(home).find((d) => d.provider === provider);
    if (!found) throw new Error(`driver not found: ${provider}`);
    const parse = found.usageFromLine;
    expect(parse, `${provider}.usageFromLine`).toBeTypeOf("function");
    if (!parse) throw new Error(`usageFromLine missing: ${provider}`);
    return (line: string) => parse.call(found, line);
  }

  it("gemini(agy): agy.jsonl의 각 줄과 합계를 정확히 센다", async () => {
    const usageFromLine = await usageParserFor("gemini");
    const lines = await readFixtureLines("agy.jsonl");
    expect(lines).toHaveLength(AGY_LINE_USAGES.length);

    const parsed = lines.map((line) => usageFromLine(line));
    expect(parsed).toEqual(AGY_LINE_USAGES);
    expect(sumUsage(parsed)).toEqual(AGY_TOTAL);
  });

  it("codex: codex.jsonl의 last만 더하고 input에서 cachedInputTokens를 뺀다", async () => {
    const usageFromLine = await usageParserFor("codex");
    const lines = await readFixtureLines("codex.jsonl");
    expect(lines).toHaveLength(CODEX_LINE_USAGES.length);

    const parsed = lines.map((line) => usageFromLine(line));
    expect(parsed).toEqual(CODEX_LINE_USAGES);
    expect(sumUsage(parsed)).toEqual(CODEX_TOTAL);
  });

  it("codex: cacheWriteInputTokens는 cacheWrite로, outputTokens는 reasoning 포함 그대로 둔다", async () => {
    const usageFromLine = await usageParserFor("codex");
    const line = JSON.stringify({
      method: "thread/tokenUsage/updated",
      params: {
        tokenUsage: {
          total: {
            totalTokens: 99999,
            inputTokens: 90000,
            cachedInputTokens: 80000,
            cacheWriteInputTokens: 5000,
            outputTokens: 9999,
            reasoningOutputTokens: 3000,
          },
          last: {
            totalTokens: 1200,
            inputTokens: 1000,
            cachedInputTokens: 400,
            cacheWriteInputTokens: 150,
            outputTokens: 200,
            reasoningOutputTokens: 50,
          },
        },
      },
    });
    expect(usageFromLine(line)).toEqual({
      input: 600,
      cacheRead: 400,
      cacheWrite: 150,
      output: 200,
    });
  });

  it("claude: claude.jsonl의 model_usage_since_last_result만 더한다(assistant·누계·최상위 usage 무시)", async () => {
    const usageFromLine = await usageParserFor("claude");
    const lines = await readFixtureLines("claude.jsonl");
    expect(lines).toHaveLength(CLAUDE_LINE_USAGES.length);

    const parsed = lines.map((line) => usageFromLine(line));
    expect(parsed).toEqual(CLAUDE_LINE_USAGES);
    expect(sumUsage(parsed)).toEqual(CLAUDE_TOTAL);
  });

  it("claude: model_usage_since_last_result에 모델이 여러 개면 모두 더한다", async () => {
    const usageFromLine = await usageParserFor("claude");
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
    expect(usageFromLine(line)).toEqual({
      input: 125,
      cacheRead: 2500,
      cacheWrite: 375,
      output: 55,
    });
  });

  it.each(["gemini", "codex", "claude"] as const)(
    "%s: 빈 줄, 깨진 JSON, 원시값, 사용량 없는 객체에서 던지지 않고 null을 돌려준다",
    async (provider) => {
      const usageFromLine = await usageParserFor(provider);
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
        '{"event":"result"}',
        '{"event":"result","result":{}}',
        '{"method":"thread/tokenUsage/updated"}',
        '{"method":"thread/tokenUsage/updated","params":{}}',
        '{"type":"result"}',
      ];
      for (const line of inputs) {
        expect(() => usageFromLine(line)).not.toThrow();
        expect(usageFromLine(line), line).toBeNull();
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

    // gemini + null 두 건은 한 묶음으로 합쳐지고, gemini + 명시 모델은 따로 묶인다.
    await f.seedJob({ provider: "gemini", model: null, createdAt: t, events: agyRaw });
    await f.seedJob({ provider: "gemini", model: null, createdAt: t, events: agyRaw });
    await f.seedJob({
      provider: "gemini",
      model: "gemini-4-neon-high",
      createdAt: t,
      events: agyRaw,
    });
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
          jobs: 1,
          usage: CODEX_TOTAL,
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

  it("since 뒤에 만들어졌거나 바뀐 일만 센다", async () => {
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
      updatedAt: "2026-12-17T05:59:00.000Z",
      events: agyRaw,
    });
    // 2) createdAt은 이전이지만 updatedAt이 since 이후 -> 포함
    await f.seedJob({
      provider: "codex",
      model: "updated-after",
      createdAt: "2026-12-16T01:00:00.000Z",
      updatedAt: "2026-12-17T06:01:00.000Z",
      events: codexRaw,
    });
    // 3) createdAt·updatedAt 모두 since 이후 -> 포함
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
    expect(report.groups).toHaveLength(2);
    expect(report.groups).toEqual(
      expect.arrayContaining([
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

  it("공통 코드는 공급자 이름으로 분기하지 않고 주입된 드라이버의 usageFromLine을 쓴다", async () => {
    const customDriver: WorkerDriver = {
      provider: "custom-worker",
      liveSteer: false,
      check: async () => ({ ok: true, version: "1.0.0" }),
      checkMode: () => ({ ok: true, mode: "auto" }),
      checkWorkspace: async () => null,
      checkGrants: async () => null,
      runTurn: vi.fn<WorkerDriver["runTurn"]>(),
      usageFromLine(line: string): TokenUsage | null {
        if (!line.startsWith("CUSTOM:")) return null;
        const n = Number(line.slice("CUSTOM:".length));
        return Number.isFinite(n) ? { input: n, cacheRead: 1, cacheWrite: 2, output: 3 } : null;
      },
    };
    const f = await setupStore([customDriver]);
    const since = new Date("2026-12-17T00:00:00.000Z");
    await f.seedJob({
      provider: "custom-worker",
      model: "custom-1",
      createdAt: "2026-12-17T01:00:00.000Z",
      events: "noise\nCUSTOM:10\nCUSTOM:25\n",
    });

    const report = await f.engine.usage({ since });
    expect(report).toEqual({
      since: since.toISOString(),
      groups: [
        {
          provider: "custom-worker",
          model: "custom-1",
          jobs: 1,
          usage: { input: 35, cacheRead: 2, cacheWrite: 4, output: 6 },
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
