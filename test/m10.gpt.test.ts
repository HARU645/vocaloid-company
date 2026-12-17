import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDrivers } from "../src/engine/local/drivers.js";
import { type JobRecord, JobStore } from "../src/engine/local/job-store.js";
import { LocalEngine } from "../src/engine/local/local-engine.js";
import { initialState } from "../src/engine/local/runner.js";
import type { Engine, UsageQuery } from "../src/engine/types.js";
import { createServer } from "../src/mcp/server.js";
import { waitMaxSecondsFor } from "../src/mcp/wait-limit.js";
import { FakeClock, FakeEngine } from "./fake-engine.js";
import { temporaryDir } from "./m2-fixtures.js";

afterEach(() => vi.unstubAllEnvs());

async function connect(
  engine: Engine,
  name: string,
  options: Parameters<typeof createServer>[1] = {},
) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(engine, { companyHome: await temporaryDir(), ...options }).connect(serverSide);
  const client = new Client({ name, version: "1.0.0" });
  onTestFinished(() => client.close());
  await client.connect(clientSide);
  return client;
}

describe("waitMaxSecondsFor", () => {
  it.each([
    ["claude-ai", 200],
    ["claude-code", 200],
    ["Desktop/ClAuDe 1", 200],
    ["org.ANTHROPIC.app", 200],
    ["openai-mcp", 37],
    ["codex", 37],
    ["claud", 37],
    ["", 37],
    [undefined, 37],
  ] as const)("chooses the cap for %j", (name, expected) => {
    expect(waitMaxSecondsFor(name, 37)).toBe(expected);
  });
});

describe.each(["wait", "gather"])("%s", (tool) => {
  it.each([
    { name: "claude-ai", expected: 200 },
    { name: "claude-code", requested: 220, expected: 200 },
    { name: "Claude Desktop", requested: 120, expected: 120 },
    { name: "x-AnThRoPiC-y", env: "31", expected: 200 },
    { name: "openai-mcp", expected: 45 },
    { name: "", expected: 45 },
    { name: "codex", requested: 46, expected: 45 },
    { name: "openai-mcp", env: "31", requested: 32, expected: 31 },
    { name: "openai-mcp", env: "31", requested: 9, expected: 9 },
    { name: "claude-ai", override: 3, expected: 3 },
    { name: "claude-code", override: 210, expected: 210 },
    { name: "openai-mcp", env: "31", override: 4, requested: 10, expected: 4 },
  ])("uses the reported duration for %j", async ({ name, env, requested, override, expected }) => {
    vi.stubEnv("VOCALOID_WAIT_MAX_SECONDS", env);
    const engine = new FakeEngine();
    const clock = new FakeClock();
    const client = await connect(engine, name, {
      clock,
      waitPollMs: 1000,
      ...(override === undefined ? {} : { waitMaxSeconds: override }),
    });
    const { jobId } = await engine.start({
      provider: "codex",
      cwd: process.cwd(),
      prompt: "일",
      network: { domains: [] },
    });
    const result = await client.callTool({
      name: tool,
      arguments: {
        job_ids: [jobId],
        ...(requested === undefined ? {} : { timeout_seconds: requested }),
      },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ timeout_seconds: expected });
    expect(clock.now()).toBe(expected * 1000);
  });

  it("lists both limits", async () => {
    vi.stubEnv("VOCALOID_WAIT_MAX_SECONDS", undefined);
    const client = await connect(new FakeEngine(), "openai-mcp");
    const { tools } = await client.listTools();
    const description = tools.find(({ name }) => name === tool)?.description;
    expect(description).toMatch(/claude/i);
    expect(description).toContain("200");
    expect(description).toContain("45");
  });
});

const records = {
  gemini: {
    file: "agy",
    lines: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 19, 20, 21, 22, 23, 24, 25],
    total: { input: 74676, cacheRead: 582010, cacheWrite: 0, output: 12514 },
  },
  codex: {
    file: "codex",
    lines: [3, 8],
    total: { input: 2482, cacheRead: 23255, cacheWrite: 0, output: 96 },
  },
  claude: {
    file: "claude",
    lines: [3, 9, 15, 18],
    total: { input: 1247, cacheRead: 122003, cacheWrite: 15753, output: 1424 },
  },
};
type Provider = keyof typeof records;

function fixture(provider: Provider) {
  return readFile(
    new URL(`./fixtures/m10-usage/${records[provider].file}.jsonl`, import.meta.url),
    "utf8",
  );
}

async function readerFactory(provider: Provider) {
  const driver = createDrivers(await temporaryDir()).find((d) => d.provider === provider);
  expect.assert(driver?.usageReader, `${provider}.usageReader`);
  return driver.usageReader.bind(driver);
}

async function parserFor(provider: Provider) {
  const createReader = await readerFactory(provider);
  return createReader();
}

function codexUpdate(threadId: string, calls: number) {
  const tokens = (n: number) => ({
    totalTokens: 21 * n,
    inputTokens: 12 * n,
    cachedInputTokens: 7 * n,
    cacheWriteInputTokens: 3 * n,
    outputTokens: 9 * n,
    reasoningOutputTokens: 4 * n,
  });
  return JSON.stringify({
    method: "thread/tokenUsage/updated",
    params: { threadId, tokenUsage: { total: tokens(calls), last: tokens(1) } },
  });
}

const oneCall = { input: 5, cacheRead: 7, cacheWrite: 3, output: 9 };
const twoCalls = { input: 10, cacheRead: 14, cacheWrite: 6, output: 18 };

describe("usageReader", () => {
  it.each([
    ["gemini", { event: "step_update", step_update: {} }],
    ["codex", { method: "thread/tokenUsage/updated", params: {} }],
    ["claude", { type: "result" }],
  ] as const)("ignores %s events without usage and incomplete JSON", async (provider, event) => {
    const parse = await parserFor(provider);
    const line = JSON.stringify(event);
    expect(parse(line)).toBeNull();
    expect(parse(line.slice(0, -1))).toBeNull();
  });

  it.each(["gemini", "codex", "claude"] as const)("counts only %s increments", async (provider) => {
    const parse = await parserFor(provider);
    const lines = (await fixture(provider)).trimEnd().split(/\r?\n/);
    const sum = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    for (const [index, line] of lines.entries()) {
      const usage = parse(line);
      if (!records[provider].lines.includes(index + 1)) {
        expect(usage, `line ${index + 1}`).toBeNull();
        continue;
      }
      expect.assert(usage, `line ${index + 1}`);
      sum.input += usage.input;
      sum.cacheRead += usage.cacheRead;
      sum.cacheWrite += usage.cacheWrite;
      sum.output += usage.output;
    }
    expect(sum).toEqual(records[provider].total);
  });

  it("ignores both cumulative agy results even when no steps precede them", async () => {
    const parse = await parserFor("gemini");
    const lines = (await fixture("gemini")).trimEnd().split(/\r?\n/);
    for (const index of [16, 25]) {
      const line = lines[index];
      expect.assert(line);
      expect(JSON.parse(line)).toMatchObject({
        event: "result",
        result: { usage: expect.any(Object) },
      });
      expect(parse(line)).toBeNull();
    }
  });

  it("ignores repeated Codex totals across turns and counts the next difference", async () => {
    const parse = await parserFor("codex");
    const lines = (await fixture("codex")).trimEnd().split(/\r?\n/);
    expect(lines.slice(2, 8).map((line) => parse(line))).toEqual([
      { input: 2406, cacheRead: 10368, cacheWrite: 0, output: 88 },
      null,
      null,
      null,
      null,
      { input: 76, cacheRead: 12887, cacheWrite: 0, output: 8 },
    ]);
  });

  it("keeps separate Codex totals for interleaved threads even when last omits calls", async () => {
    const parse = await parserFor("codex");
    expect(parse(codexUpdate("a", 1))).toEqual(oneCall);
    expect(parse(codexUpdate("b", 1))).toEqual(oneCall);
    expect(parse(codexUpdate("a", 3))).toEqual(twoCalls);
    expect(parse(codexUpdate("b", 1))).toBeNull();
    expect(parse(codexUpdate("b", 2))).toEqual(oneCall);
  });

  it("uses a decreased Codex total as the new baseline", async () => {
    const parse = await parserFor("codex");
    expect(parse(codexUpdate("a", 4))).toEqual({
      input: 20,
      cacheRead: 28,
      cacheWrite: 12,
      output: 36,
    });
    expect(parse(codexUpdate("a", 2))).toEqual(twoCalls);
    expect(parse(codexUpdate("a", 2))).toBeNull();
    expect(parse(codexUpdate("a", 3))).toEqual(oneCall);
  });

  it("isolates two active readers created by the same Codex driver", async () => {
    const createReader = await readerFactory("codex");
    const first = createReader();
    expect(first(codexUpdate("a", 1))).toEqual(oneCall);
    const second = createReader();
    expect(second(codexUpdate("a", 1))).toEqual(oneCall);
    expect(second(codexUpdate("a", 3))).toEqual(twoCalls);
    expect(first(codexUpdate("a", 1))).toBeNull();
    expect(first(codexUpdate("a", 3))).toEqual(twoCalls);
  });

  it("counts all Claude models since the last result", async () => {
    const parse = await parserFor("claude");
    const line = JSON.stringify({
      type: "result",
      model_usage_since_last_result: {
        a: {
          inputTokens: 1,
          cacheReadInputTokens: 2,
          cacheCreationInputTokens: 3,
          outputTokens: 4,
        },
        b: {
          inputTokens: 10,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 30,
          outputTokens: 40,
        },
      },
    });
    expect(parse(line)).toEqual({
      input: 11,
      cacheRead: 22,
      cacheWrite: 33,
      output: 44,
    });
  });

  it("keeps the Codex baseline across malformed and unrelated lines", async () => {
    const parse = await parserFor("codex");
    expect(parse(codexUpdate("a", 1))).toEqual(oneCall);
    expect(parse("{")).toBeNull();
    expect(parse('{"method":"turn/completed"}')).toBeNull();
    expect(parse(codexUpdate("a", 1))).toBeNull();
    expect(parse(codexUpdate("a", 2))).toEqual(oneCall);
  });
});

const since = new Date("2026-12-17T06:00:00.000Z");
const old = "2026-12-17T05:59:59.000Z";
const recent = "2026-12-17T06:00:01.000Z";
const missing = "vc-00000000-0000-4000-8000-000000000000";

async function company() {
  const home = await temporaryDir();
  const store = new JobStore(home);
  const engine = new LocalEngine({ store, drivers: createDrivers(home), spawnRunner: vi.fn() });

  async function seed(
    provider: Provider,
    model: string | null,
    createdAt = recent,
    updatedAt = createdAt,
  ) {
    const id = `vc-${randomUUID()}`;
    const job: JobRecord = {
      id,
      provider,
      model,
      createdAt,
      cwd: home,
      thinking: null,
      title: null,
      cliVersion: null,
      mode: provider === "claude" ? "acceptEdits" : "auto",
      systemPrompt: null,
      grants: { folders: [], domains: [] },
    };
    const dir = store.dir(id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "job.json"), JSON.stringify(job));
    await writeFile(
      join(dir, "state.json"),
      JSON.stringify({ ...initialState(job), state: "done", updatedAt }),
    );
    await writeFile(join(dir, "events.jsonl"), await fixture(provider));
    return id;
  }
  return { engine, seed, store };
}

describe("LocalEngine.usage", () => {
  it("includes newly created and recently updated jobs, grouped by provider and recorded model", async () => {
    const { engine, seed } = await company();
    await seed("gemini", null);
    await seed("gemini", null, old, recent);
    await seed("gemini", "shared");
    await seed("codex", "shared");
    await seed("claude", null);
    await seed("claude", "old-model", old);
    const report = await engine.usage({ since });
    expect(report.since).toBe(since.toISOString());
    expect(report.unknown).toEqual([]);
    expect(report.groups).toHaveLength(4);
    expect(report.groups).toEqual(
      expect.arrayContaining([
        {
          provider: "gemini",
          model: null,
          jobs: 2,
          usage: { input: 149352, cacheRead: 1164020, cacheWrite: 0, output: 25028 },
        },
        { provider: "gemini", model: "shared", jobs: 1, usage: records.gemini.total },
        { provider: "codex", model: "shared", jobs: 1, usage: records.codex.total },
        { provider: "claude", model: null, jobs: 1, usage: records.claude.total },
      ]),
    );
  });

  it("starts a fresh reader for each job and each scan of the same Codex records", async () => {
    const { engine, seed, store } = await company();
    for (let i = 0; i < 2; i++) {
      const id = await seed("codex", null);
      await writeFile(join(store.dir(id), "events.jsonl"), `${codexUpdate("a", 1)}\n`);
    }
    for (let i = 0; i < 2; i++) {
      const report = await engine.usage({ since });
      expect(report.groups).toEqual([{ provider: "codex", model: null, jobs: 2, usage: twoCalls }]);
    }
  });

  it("selects only the named jobs even before since and reports missing IDs", async () => {
    const { engine, seed } = await company();
    const id = await seed("codex", null, old);
    await seed("codex", null);
    const report = await engine.usage({ since, jobIds: [missing, id] });
    expect(report.unknown).toEqual([missing]);
    expect(report.groups).toEqual([
      { provider: "codex", model: null, jobs: 1, usage: records.codex.total },
    ]);
  });

  it("skips an unreadable job record without losing other jobs", async () => {
    const { engine, seed, store } = await company();
    const broken = await seed("gemini", null);
    await writeFile(join(store.dir(broken), "job.json"), "{");
    await seed("claude", "test-model");
    const report = await engine.usage({ since });
    expect(report.groups).toEqual([
      { provider: "claude", model: "test-model", jobs: 1, usage: records.claude.total },
    ]);
    expect(report.unknown).toEqual([]);
  });
});

async function usageClient() {
  const usage = vi.fn(async (query: UsageQuery) => ({
    since: query.since.toISOString(),
    groups: [],
    unknown: query.jobIds ?? [],
  }));
  const client = await connect(Object.assign(new FakeEngine(), { usage }), "openai-mcp");
  return { client, usage };
}

const jobIds = Array.from({ length: 51 }, () => `vc-${randomUUID()}`);

describe("usage tool", () => {
  it("describes read-only token counts and distinguishes them from remaining quota", async () => {
    const { client } = await usageClient();
    const { tools } = await client.listTools();
    const tool = tools.find(({ name }) => name === "usage");
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.description).toContain("토큰");
    expect(tool?.description).toContain("구독");
    expect(tool?.description).toContain("한도");
  });

  it.each([
    { args: {}, hours: 24 },
    { args: { hours: 2 }, hours: 2 },
    { args: { hours: 720 }, hours: 720 },
  ])("queries the last $hours hours for $args", async ({ args, hours }) => {
    const { client, usage } = await usageClient();
    const offset = hours * 3600000;
    const earliest = Date.now() - offset;
    const result = await client.callTool({ name: "usage", arguments: args });
    const latest = Date.now() - offset;
    expect(result.isError).not.toBe(true);
    expect(usage).toHaveBeenCalledTimes(1);
    const query = usage.mock.calls[0]?.[0];
    expect.assert(query);
    expect(query.jobIds).toBeUndefined();
    expect(query.since.getTime()).toBeGreaterThanOrEqual(earliest);
    expect(query.since.getTime()).toBeLessThanOrEqual(latest);
    expect(result.structuredContent).toEqual({
      since: query.since.toISOString(),
      groups: [],
      unknown: [],
    });
  });

  it("accepts 50 job_ids", async () => {
    const { client, usage } = await usageClient();
    const ids = jobIds.slice(0, 50);
    const result = await client.callTool({ name: "usage", arguments: { job_ids: ids } });
    expect(result.isError).not.toBe(true);
    expect(usage.mock.calls[0]?.[0].jobIds?.toSorted()).toEqual(ids.toSorted());
  });

  it.each([{ hours: 721 }, { hours: "24" }, { job_ids: jobIds }, { job_ids: [42] }])(
    "rejects invalid input %# before calling the engine",
    async (args) => {
      const { client, usage } = await usageClient();
      const result = await client.callTool({ name: "usage", arguments: args });
      expect(result.isError).toBe(true);
      expect(usage).not.toHaveBeenCalled();
    },
  );

  it("prioritizes job_ids over hours and returns snake_case fields", async () => {
    const { engine, seed } = await company();
    const id = await seed("claude", null, "2000-01-01T00:00:00.000Z");
    await seed("gemini", null, new Date().toISOString());
    const client = await connect(engine, "claude-ai");
    const result = await client.callTool({
      name: "usage",
      arguments: { job_ids: [id, missing], hours: 1 },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      since: expect.any(String),
      groups: [
        {
          provider: "claude",
          model: null,
          jobs: 1,
          usage: { input: 1247, cache_read: 122003, cache_write: 15753, output: 1424 },
        },
      ],
      unknown: [missing],
    });
  });
});
