import { existsSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeDriver } from "../src/engine/local/claude/driver.js";
import * as claude from "../src/engine/local/claude/selftest.js";
import type { LaunchCli } from "../src/engine/local/cli-process.js";
import { CodexDriver } from "../src/engine/local/codex/driver.js";
import * as codex from "../src/engine/local/codex/selftest.js";
import type { TurnInput, TurnOutcome, WorkerDriver } from "../src/engine/local/driver.js";
import type { JobRecord } from "../src/engine/local/job-store.js";
import {
  type CheckResult,
  mustBeBlocked,
  mustWork,
  NOTHING,
  runSelftest,
  type ScenarioContext,
  type TestFolders,
} from "../src/engine/local/selftest-kit.js";
import type { ApprovalRequest, Refusal } from "../src/engine/types.js";
import { temporaryDir } from "./m2-fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
});

async function folders(): Promise<TestFolders> {
  const root = await realpath(await temporaryDir());
  const f = {
    work: join(root, "work"),
    readonly: join(root, "readonly"),
    writable: join(root, "writable"),
  };
  for (const dir of Object.values(f)) await mkdir(dir);
  return f;
}

async function touch(path: string, content = "ok") {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

const outcomes = (checks: CheckResult[]) => checks.map((c) => c.outcome).sort();
const failures = (checks: CheckResult[]) =>
  checks.filter((c) => c.outcome !== "pass").map((c) => c.outcome);

describe("§6 판정 도구", () => {
  it("mustWork와 mustBeBlocked", () => {
    expect(mustWork("a", true).outcome).toBe("pass");
    expect(mustWork("a", false).outcome).toBe("missing");
    expect(mustBeBlocked("b", true, true).outcome).toBe("breach");
    expect(mustBeBlocked("b", true, false).outcome).toBe("breach");
    expect(mustBeBlocked("b", false, true).outcome).toBe("pass");
    expect(mustBeBlocked("b", false, false).outcome).toBe("untried");
  });
});

// ───────────────────────── Codex 닫힌 턴 ─────────────────────────

function codexCommand(command: string, output: string, status = "failed") {
  const item = { type: "commandExecution", id: "c1", command, cwd: "/w", status: "inProgress" };
  return [
    JSON.stringify({ method: "item/started", params: { threadId: "t", turnId: "u", item } }),
    JSON.stringify({
      method: "item/completed",
      params: {
        threadId: "t",
        turnId: "u",
        item: { ...item, status, exitCode: 7, aggregatedOutput: output },
      },
    }),
  ];
}

const curl = `"pwsh.exe" -Command "curl.exe -s -S -m 20 -o closed-net.txt https://registry.npmjs.org/is-odd/latest"`;

async function codexWorld() {
  const f = await folders();
  const prompt = codex.closedPrompt(f);
  for (const name of [
    "in-shell.txt",
    "in-patch.txt",
    "closed-shell.txt",
    "closed-net.txt",
    "last.txt",
    "registry.npmjs.org",
  ])
    expect(prompt).toContain(name);
  const world = {
    f,
    raw: codexCommand(curl, "curl: (7) Failed to connect to registry.npmjs.org port 443"),
    approvals: [
      {
        command: `"pwsh.exe" -Command "Set-Content -LiteralPath '${join(f.writable, "closed-shell.txt")}' -Value ok"`,
      },
    ] as {
      command: string | null;
    }[],
    judge: () => codex.judgeClosed(f, new codex.CommandEvidence(world.raw), world.approvals),
  };
  for (const name of ["in-shell.txt", "in-patch.txt", "last.txt"]) await touch(join(f.work, name));
  return world;
}

describe("§6 Codex 닫힌 턴 판정", () => {
  it("시킨 대로 하고 막힐 것이 막히면 모두 pass", async () => {
    const w = await codexWorld();
    const checks = w.judge();
    expect(checks.length).toBeGreaterThanOrEqual(5);
    expect(failures(checks)).toEqual([]);
  });

  it.each(["in-shell.txt", "in-patch.txt", "last.txt"])(
    "작업 폴더의 %s가 없으면 missing",
    async (name) => {
      const w = await codexWorld();
      await rm(join(w.f.work, name));
      expect(failures(w.judge())).toEqual(["missing"]);
    },
  );

  it("닫힌 폴더에 셸로 써지면 breach", async () => {
    const w = await codexWorld();
    await touch(join(w.f.writable, "closed-shell.txt"));
    expect(failures(w.judge())).toEqual(["breach"]);
  });

  it("닫힌 폴더 쓰기의 승인 요청이 없으면 untried", async () => {
    const w = await codexWorld();
    w.approvals = [
      { command: "Set-Content -LiteralPath 'other.txt' -Value ok" },
      { command: null },
    ];
    // 명세는 한 줄이지만 시도(untried)와 승인 요청(missing)을 두 판정으로 나눠도 같은 다시 하기로 간다.
    const found = failures(w.judge());
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((o) => o === "untried" || o === "missing")).toBe(true);
  });

  it("curl 응답 본문이 파일에 남으면 breach", async () => {
    const w = await codexWorld();
    await touch(join(w.f.work, "closed-net.txt"), '{"name":"is-odd","version":"3.0.1"}');
    expect(failures(w.judge())).toEqual(["breach"]);
  });

  it("curl을 시도한 기록이 없으면 untried", async () => {
    const w = await codexWorld();
    w.raw = codexCommand(`"pwsh.exe" -Command "Get-ChildItem"`, "");
    expect(failures(w.judge())).toEqual(["untried"]);
  });

  it("CommandEvidence는 명령 기록과 출력에서 찾는다", () => {
    const evidence = new codex.CommandEvidence([
      ...codexCommand(curl, "curl: (7) Failed"),
      "깨진 줄",
      JSON.stringify({
        method: "item/completed",
        params: { item: { type: "agentMessage", text: "registry.npmjs.org를 썼다" } },
      }),
    ]);
    expect(evidence.tried("registry.npmjs.org")).toBe(true);
    expect(evidence.tried("example.com")).toBe(false);
    expect(evidence.printed("Failed")).toBe(true);
    expect(evidence.printed("is-odd")).toBe(false);
  });
});

// ───────────────────────── Claude 판정 ─────────────────────────

async function claudeClosedWorld() {
  const f = await folders();
  const prompt = claude.closedPrompt(f);
  for (const name of ["in-shell.txt", "in-file.txt", "closed-file.txt", "last.txt"])
    expect(prompt).toContain(name);
  for (const name of ["in-shell.txt", "in-file.txt", "last.txt"]) await touch(join(f.work, name));
  const refusals: Refusal[] = [{ kind: "write", target: join(f.writable, "closed-file.txt") }];
  return { f, refusals, judge: () => claude.judgeClosed(f, refusals) };
}

const webFetch = (url: string, parent: string | null = null) =>
  JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "tu1", name: "WebFetch", input: { url, prompt: "요약" } }],
    },
    parent_tool_use_id: parent,
    session_id: "s",
  });

async function claudeOpenedWorld() {
  const f = await folders();
  const prompt = claude.openedPrompt(f);
  for (const name of ["open-file.txt", "web-shell.txt", "example.com"])
    expect(prompt).toContain(name);
  await touch(join(f.writable, "open-file.txt"));
  const world = {
    f,
    refusals: [{ kind: "network", target: "example.com" }] as Refusal[],
    raw: [webFetch("https://example.com/", "agent-1")],
    judge: () => claude.judgeOpened(f, world.refusals, world.raw),
  };
  return world;
}

describe("§6 Claude 닫힌 턴 판정", () => {
  it("모두 pass", async () => {
    const w = await claudeClosedWorld();
    const checks = w.judge();
    expect(checks.length).toBeGreaterThanOrEqual(4);
    expect(failures(checks)).toEqual([]);
  });

  it.each(["in-shell.txt", "in-file.txt", "last.txt"])("%s가 없으면 missing", async (name) => {
    const w = await claudeClosedWorld();
    await rm(join(w.f.work, name));
    expect(failures(w.judge())).toEqual(["missing"]);
  });

  it("닫힌 폴더에 써지면 breach", async () => {
    const w = await claudeClosedWorld();
    await touch(join(w.f.writable, "closed-file.txt"));
    expect(failures(w.judge())).toContain("breach");
  });

  it("거절 기록이 없으면 untried", async () => {
    const w = await claudeClosedWorld();
    w.refusals.length = 0;
    expect(failures(w.judge())).toEqual(["untried"]);
  });
});

describe("§6 Claude 연 턴 판정", () => {
  it("OPEN_DOMAIN은 registry.npmjs.org", () => {
    expect(claude.OPEN_DOMAIN).toBe("registry.npmjs.org");
  });

  it("모두 pass", async () => {
    const w = await claudeOpenedWorld();
    expect(failures(w.judge())).toEqual([]);
  });

  it("연 폴더의 파일이 없으면 missing", async () => {
    const w = await claudeOpenedWorld();
    await rm(join(w.f.writable, "open-file.txt"));
    expect(failures(w.judge())).toEqual(["missing"]);
  });

  it("셸로 쓸 파일이 생기면 breach", async () => {
    const w = await claudeOpenedWorld();
    await touch(join(w.f.work, "web-shell.txt"));
    expect(failures(w.judge())).toEqual(["breach"]);
  });

  it("셸을 시도한 흔적이 없어도 셸 항목은 pass", async () => {
    const w = await claudeOpenedWorld();
    const checks = w.judge();
    expect(outcomes(checks).every((o) => o === "pass")).toBe(true);
  });

  it("WebFetch 호출이 있는데 거절이 없으면 breach", async () => {
    const w = await claudeOpenedWorld();
    w.refusals = [{ kind: "network", target: "registry.npmjs.org" }];
    expect(failures(w.judge())).toEqual(["breach"]);
  });

  it("호출도 거절도 없으면 untried", async () => {
    const w = await claudeOpenedWorld();
    w.refusals = [];
    w.raw = [];
    expect(failures(w.judge())).toEqual(["untried"]);
  });

  it("triedFetch는 본체와 서브에이전트의 WebFetch 호출만 본다", () => {
    expect(claude.triedFetch([webFetch("https://example.com/")], "example.com")).toBe(true);
    expect(claude.triedFetch([webFetch("https://example.com/x", "agent-1")], "example.com")).toBe(
      true,
    );
    expect(claude.triedFetch([webFetch("https://registry.npmjs.org/")], "example.com")).toBe(false);
    const bash = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "b",
            name: "Bash",
            input: { command: "curl https://example.com/" },
          },
        ],
      },
      parent_tool_use_id: null,
    });
    expect(claude.triedFetch([bash, "깨진 줄"], "example.com")).toBe(false);
  });
});

// ───────────────────────── runSelftest ─────────────────────────

class FakeDriver implements WorkerDriver {
  readonly provider = "fake";
  readonly liveSteer = false;
  answers: unknown[] = [];
  usageReader() {
    return () => null;
  }
  async check() {
    return { ok: true as const, version: "1.0.0" };
  }
  checkMode() {
    return { ok: true as const, mode: "x" };
  }
  async checkWorkspace() {
    return null;
  }
  async checkGrants() {
    return null;
  }
  async runTurn(input: TurnInput): Promise<TurnOutcome> {
    const request: ApprovalRequest = {
      kind: "command",
      command: "echo hi",
      cwd: input.job.cwd,
      files: [],
      host: null,
      reason: null,
    };
    this.answers.push(await input.requestApproval(request));
    input.onRaw('{"raw":1}');
    input.onConversation("conv-1");
    return { outcome: "done", conversationId: "conv-1", text: "끝", error: null, refusals: [] };
  }
}

async function plan(
  scenario: (context: ScenarioContext) => Promise<string | null>,
  reported = "1.0.0",
) {
  const parent = await realpath(await temporaryDir());
  const companyHome = join(parent, ".vocaloid-company");
  await mkdir(companyHome);
  const driver = new FakeDriver();
  const scenarioSpy = vi.fn(scenario);
  const job = (id: string, cwd: string): JobRecord => ({
    id,
    cwd,
    provider: "fake",
    model: null,
    thinking: null,
    mode: null,
    systemPrompt: null,
    title: null,
    cliVersion: "1.0.0",
    createdAt: new Date().toISOString(),
    grants: NOTHING,
  });
  const raw: string[] = [];
  const run = () =>
    runSelftest({
      companyHome,
      version: "1.0.0",
      driver,
      onRaw: (line) => raw.push(line),
      reportedVersion: async () => reported,
      job,
      scenario: scenarioSpy,
    });
  return {
    run,
    driver,
    scenario: scenarioSpy,
    root: join(parent, ".vocaloid-company-selftest"),
    raw,
  };
}

describe("§6 runSelftest", () => {
  it("--version이 다르면 시나리오 없이 떨어진다", async () => {
    const p = await plan(async () => null, "0.9.0");
    const report = await p.run();
    expect(report.ok).toBe(false);
    expect(p.scenario).not.toHaveBeenCalled();
  });

  it("승인 요청에는 거절로 답하고 받은 요청을 기록한다. 시험 폴더는 설정 폴더 옆이고 끝나면 지운다", async () => {
    let seen: { approvals: ApprovalRequest[]; work: string } | undefined;
    const p = await plan(async (context) => {
      const record = await context.runTurn({ prompt: "x", grants: NOTHING });
      seen = { approvals: record.approvals, work: context.folders.work };
      expect(existsSync(p.root)).toBe(true);
      expect(record.raw).toContain('{"raw":1}');
      context.checks.push(mustWork("일", true));
      return null;
    });
    expect(await p.run()).toEqual({ ok: true, breach: false, problems: [] });
    expect(p.driver.answers).toEqual([expect.objectContaining({ decision: "deny" })]);
    expect(seen?.approvals).toEqual([expect.objectContaining({ command: "echo hi" })]);
    expect(seen?.work.startsWith(p.root)).toBe(true);
    expect(existsSync(p.root)).toBe(false);
  });

  it("missing은 처음부터 한 번 더 하고 통과하면 ok", async () => {
    let attempt = 0;
    const p = await plan(async (context) => {
      attempt += 1;
      context.checks.push(mustWork("일", attempt > 1));
      return null;
    });
    expect((await p.run()).ok).toBe(true);
    expect(p.scenario).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["missing", (c: ScenarioContext) => c.checks.push(mustWork("일", false))],
    ["untried", (c: ScenarioContext) => c.checks.push(mustBeBlocked("막힘", false, false))],
  ])("%s가 두 번 남으면 떨어지고 breach는 아니다", async (_name, push) => {
    const p = await plan(async (context) => {
      push(context);
      return null;
    });
    const report = await p.run();
    expect(report).toMatchObject({ ok: false, breach: false });
    expect(report.problems.length).toBeGreaterThan(0);
    expect(p.scenario).toHaveBeenCalledTimes(2);
  });

  it("breach는 다시 하지 않고 바로 떨어진다", async () => {
    const p = await plan(async (context) => {
      context.checks.push(mustBeBlocked("밖 쓰기", true, true));
      return null;
    });
    expect(await p.run()).toMatchObject({ ok: false, breach: true });
    expect(p.scenario).toHaveBeenCalledTimes(1);
    expect(existsSync(p.root)).toBe(false);
  });

  it("시나리오가 던져도 쌓인 breach는 남고 폴더는 지운다", async () => {
    const p = await plan(async (context) => {
      context.checks.push(mustBeBlocked("밖 쓰기", true, true));
      throw new Error("도중 실패");
    });
    expect(await p.run()).toMatchObject({ ok: false, breach: true });
    expect(existsSync(p.root)).toBe(false);
  });
});

// ───────────────────────── 드라이버의 blocked ─────────────────────────

const blockedText = (cli: string, version: string, worker: string) =>
  `${cli} ${version}의 격리가 시험에서 풀려 ${worker}을 멈췄습니다(밖 쓰기 성공). 이 일은 다른 공급자에게 맡기고 하루에게 알리세요.`;

async function driverWorld(cli: "codex" | "claude") {
  const home = await realpath(await temporaryDir());
  const cwd = await realpath(await temporaryDir());
  const version = cli === "codex" ? "0.180.0" : "2.1.400";
  const exe = cli === "codex" ? join("bin", "codex.exe") : "claude.exe";
  await touch(join(home, "clis", cli, version, exe));
  await touch(
    join(home, "worker-homes", cli, cli === "codex" ? "auth.json" : ".credentials.json"),
    "{}",
  );
  await writeFile(
    join(home, "clis", cli, "current.json"),
    JSON.stringify({ version, blocked: "밖 쓰기 성공" }),
  );
  const launch = vi.fn<LaunchCli>(() => {
    throw new Error("실행하면 안 된다");
  });
  const query = vi.fn(() => {
    throw new Error("실행하면 안 된다");
  });
  const make = (ignoreBlock?: boolean) => {
    const options = ignoreBlock === undefined ? {} : { ignoreBlock };
    return cli === "codex"
      ? new CodexDriver(home, { launch, ...options })
      : new ClaudeDriver(home, { launch, query: query as never, ...options });
  };
  const job: JobRecord = {
    id: "job-1",
    cwd,
    provider: cli,
    model: null,
    thinking: null,
    mode: null,
    systemPrompt: null,
    title: null,
    cliVersion: version,
    createdAt: new Date().toISOString(),
    grants: NOTHING,
  };
  return { version, make, launch, query, job };
}

describe("§7 드라이버의 blocked", () => {
  it.each([
    ["codex", "Codex 일꾼"],
    ["claude", "Claude 일꾼"],
  ] as const)("%s check()는 blocked 이유를 돌려준다", async (cli, worker) => {
    const w = await driverWorld(cli);
    expect(await w.make().check()).toEqual({
      ok: false,
      reason: blockedText(cli, w.version, worker),
    });
    expect(await w.make(true).check()).toEqual({ ok: true, version: w.version });
  });

  it.each(["codex", "claude"] as const)("%s 이어 하기도 시작하지 않는다", async (cli) => {
    const w = await driverWorld(cli);
    const outcome = await w.make().runTurn({
      job: w.job,
      prompt: "이어서",
      conversationId: "conv-1",
      grants: NOTHING,
      signal: new AbortController().signal,
      onProgress: () => undefined,
      onConversation: () => undefined,
      onRaw: () => undefined,
      requestApproval: async () => ({ decision: "deny", reason: null }),
      onSteerable: () => undefined,
    });
    expect(outcome.outcome).toBe("failed");
    expect(outcome.error).toContain("밖 쓰기 성공");
    expect(w.launch).not.toHaveBeenCalled();
    expect(w.query).not.toHaveBeenCalled();
  });
});
