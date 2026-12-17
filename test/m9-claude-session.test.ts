// M9 명세 7절의 드라이버 검사와 턴. SDK는 가짜 query로 바꾸고 프로세스는 진짜로 띄운다.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MIN_CLAUDE_VERSION } from "../src/engine/local/claude/driver.js";
import { BACKGROUND_SHELL_MS } from "../src/engine/local/claude/turn-events.js";
import type { TurnInput } from "../src/engine/local/driver.js";
import type { Grants } from "../src/engine/types.js";
import {
  alive,
  assistant,
  claudeWorld,
  expectGone,
  type FakeRun,
  init,
  noGrants,
  result,
  type Script,
  taskOrigin,
  tasks,
  textOf,
  toolResult,
  toolUse,
  turnHarness,
  VERSION,
} from "./m9-claude-fixtures.js";

type World = Awaited<ReturnType<typeof claudeWorld>>;

/** 첫 지시를 받고 답한 뒤 입력이 닫히기를 기다린다. */
const answering: Script = async function* (run) {
  yield init(run.sessionId);
  await run.next();
  yield result("끝냈습니다");
  await run.drained;
};

async function turn(script: Script, overrides: Partial<TurnInput> = {}, world?: World) {
  const w = world ?? (await claudeWorld());
  const fake = w.driver(script);
  const harness = turnHarness(w.job, overrides);
  const outcome = await fake.driver.runTurn(harness.input);
  return { world: w, ...fake, ...harness, outcome };
}

/** 훅에 도구 호출을 묻고 거절했는지 */
async function denies(options: Options, tool: string, input: object) {
  const outputs = await Promise.all(
    (options.hooks?.PreToolUse ?? [])
      .flatMap((matcher) => matcher.hooks)
      .map((hook) =>
        hook(
          {
            hook_event_name: "PreToolUse",
            tool_name: tool,
            tool_input: input,
            tool_use_id: "toolu_1",
            session_id: "s",
            transcript_path: "",
            cwd: options.cwd ?? "",
          },
          "toolu_1",
          { signal: new AbortController().signal },
        ),
      ),
  );
  return JSON.stringify(outputs).includes('"permissionDecision":"deny"');
}

afterEach(() => vi.useRealTimers());

// 가짜 시계를 걸기 전의 진짜 타이머
const realTimeout = setTimeout;
const realDelay = (ms: number) => new Promise((resolve) => realTimeout(resolve, ms));

/**
 * 가짜 시계가 걸린 뒤 step씩 넘긴다. 실제 입출력이 끼어들 틈은 setImmediate로 준다.
 * closed가 true가 된 뒤에는 실제 100ms에 200ms씩만 넘긴다. 빨리 넘기면 taskkill이 도는 동안
 * killTree의 확인 시한이 지나 버린다.
 * 실제 시간 20초 안에 끝나지 않으면 가짜 claude를 죽여 턴을 풀고 실패한다.
 */
async function drive(
  world: World,
  finished: () => boolean,
  step: number,
  closed: () => boolean = () => false,
) {
  const started = performance.now();
  // 3시간을 넘겨도 닫지 않으면 더 넘기지 않는다.
  let advanced = 0;
  while (!finished() && performance.now() - started < 20_000) {
    if (closed()) await realDelay(100);
    else await new Promise((resolve) => setImmediate(resolve));
    if (!vi.isFakeTimers() || advanced > 3 * 60 * 60_000) continue;
    const next = closed() ? Math.min(step, 200) : step;
    advanced += next;
    await vi.advanceTimersByTimeAsync(next);
  }
  vi.useRealTimers();
  const stuck = !finished();
  if (stuck) for (const pid of await world.pids()) process.kill(pid, "SIGKILL");
  expect(stuck, "턴이 끝나지 않음").toBe(false);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("ClaudeDriver의 검사", () => {
  async function check(version: string) {
    const world = await claudeWorld();
    const dir = join(world.home, "clis", "claude");
    if (version !== VERSION) {
      await mkdir(join(dir, version), { recursive: true });
      await writeFile(join(dir, version, "claude.exe"), "");
      await writeFile(join(dir, "current.json"), JSON.stringify({ version }));
    }
    return world.driver(answering).driver.check();
  }

  it.each([VERSION, MIN_CLAUDE_VERSION, "2.1.1000", "2.2.0", "10.0.0"])(
    "%s는 쓸 수 있다",
    async (version) => {
      expect(await check(version)).toEqual({ ok: true, version });
    },
  );

  it.each(["2.1.326", "2.1.99", "2.0.999", "1.9.500"])(
    "%s는 낮아서 설치를 안내한다",
    async (version) => {
      expect(await check(version)).toEqual({
        ok: false,
        reason: expect.stringContaining("npm run install:claude"),
      });
    },
  );

  it("설치나 로그인이 없으면 안내한다", async () => {
    const world = await claudeWorld();
    const { driver } = world.driver(answering);
    await rm(join(world.configDir, ".credentials.json"));
    expect(await driver.check()).toEqual({
      ok: false,
      reason: expect.stringMatching(/login|로그인/),
    });
    await rm(join(world.home, "clis"), { recursive: true });
    expect(await driver.check()).toEqual({
      ok: false,
      reason: expect.stringContaining("npm run install:claude"),
    });
  });

  it("모드는 생략과 acceptEdits만 받는다", async () => {
    const { driver } = (await claudeWorld()).driver(answering);
    expect(driver.checkMode()).toEqual({ ok: true, mode: "acceptEdits" });
    expect(driver.checkMode("acceptEdits")).toEqual({ ok: true, mode: "acceptEdits" });
    for (const mode of ["auto", "bypassPermissions", "default", "plan", "dontAsk"]) {
      expect(driver.checkMode(mode), mode).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/\S/),
      });
    }
  });

  it("설정 폴더는 쓰기로 열지 않고 도메인은 연다", async () => {
    const world = await claudeWorld();
    const { driver } = world.driver(answering);
    const open = (path: string): Grants => ({
      folders: [{ path, access: "write" }],
      domains: [],
    });
    expect(await driver.checkGrants(open(world.home))).not.toBeNull();
    expect(await driver.checkGrants(open(world.outside))).toBeNull();
    expect(await driver.checkGrants({ folders: [], domains: ["example.org"] })).toBeNull();
    expect(await driver.checkWorkspace(world.userHome)).not.toBeNull();
    expect(await driver.checkWorkspace(world.cwd)).toBeNull();
  });

  it.each<[string, (world: World) => Promise<unknown> | unknown]>([
    ["작업 폴더가 없어짐", (world) => rm(world.cwd, { recursive: true })],
    ["로그인 파일이 없어짐", (world) => rm(join(world.configDir, ".credentials.json"))],
    ["실행 파일이 없어짐", (world) => rm(world.exe)],
    [
      "틀린 사고 수준",
      (world) => {
        world.job.thinking = "ultra";
      },
    ],
  ])("runTurn: %s이면 띄우지 않고 failed다", async (_, break_) => {
    const world = await claudeWorld();
    await break_(world);
    const { outcome, calls } = await turn(answering, {}, world);
    expect(outcome).toMatchObject({ outcome: "failed", error: expect.stringMatching(/\S/) });
    expect(calls.options).toEqual([]);
    expect(world.launches).toEqual([]);
  });

  it("runTurn: 설정 폴더를 쓰기로 열어 둔 턴은 띄우지 않는다", async () => {
    const world = await claudeWorld();
    const grants: Grants = { folders: [{ path: world.home, access: "write" }], domains: [] };
    const { outcome, calls } = await turn(answering, { grants }, world);
    expect(outcome.outcome).toBe("failed");
    expect(calls.options).toEqual([]);
  });
});

describe("Claude 턴", { timeout: 30_000 }, () => {
  it("전용 설정과 거른 환경으로 첫 턴을 돌리고 답변을 돌려준다", async () => {
    const world = await claudeWorld();
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-parent");
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("Claude_Code_Entrypoint", "desktop");
    vi.stubEnv("PASEO_AGENT_ID", "x");
    const { outcome, calls, seen } = await turn(answering, {}, world);

    const [options] = calls.options;
    expect(outcome).toMatchObject({
      outcome: "done",
      text: "끝냈습니다",
      error: null,
      refusals: [],
      conversationId: options?.sessionId,
    });
    expect(options?.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(options?.resume).toBeUndefined();
    expect(options?.cwd).toBe(world.cwd);
    expect(options?.pathToClaudeCodeExecutable).toBe(world.exe);
    expect(options?.env).toMatchObject({
      CLAUDE_CONFIG_DIR: world.configDir,
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      DISABLE_AUTOUPDATER: "1",
    });
    for (const name of ["ANTHROPIC_API_KEY", "CLAUDECODE", "Claude_Code_Entrypoint"]) {
      expect(options?.env).not.toHaveProperty(name);
    }
    expect(options?.env).not.toHaveProperty("PASEO_AGENT_ID");
    expect(calls.received.map(textOf)).toEqual(["첫 지시"]);
    expect(seen.conversations).toEqual([options?.sessionId]);
    expect(seen.steerable.at(-1)).toBeNull();
    expect(calls.close).toBe(0);
  });

  it("이어 할 때는 resume을 주고 권한 옵션을 첫 턴과 같게 준다", async () => {
    const world = await claudeWorld();
    const first = await turn(answering, {}, world);
    const second = await turn(answering, { conversationId: first.outcome.conversationId }, world);
    const [a] = first.calls.options;
    const [b] = second.calls.options;
    expect(b?.resume).toBe(first.outcome.conversationId);
    expect(b?.sessionId).toBeUndefined();
    for (const key of [
      "tools",
      "disallowedTools",
      "allowedTools",
      "settings",
      "permissionMode",
      "settingSources",
      "strictMcpConfig",
      "mcpServers",
      "systemPrompt",
      "model",
    ] as const) {
      expect(b?.[key], key).toEqual(a?.[key]);
    }
    expect(b?.canUseTool).toBeTypeOf("function");
    expect(b?.hooks?.PreToolUse).toBeDefined();
  });

  it("나중에 도메인을 연 턴은 셸이 없고 지시문에 웹 안내가 붙는다", async () => {
    const world = await claudeWorld();
    const grants: Grants = { folders: [], domains: ["example.org"] };
    let shell: boolean | undefined;
    let web: boolean | undefined;
    let record: boolean | undefined;
    const { calls } = await turn(
      async function* (run) {
        yield init(run.sessionId);
        await run.next();
        shell = await denies(run.options, "Bash", { command: "ls" });
        web = await denies(run.options, "WebFetch", { url: "https://example.org/" });
        // 첫 판정부터 이 대화의 기록 폴더를 알아야 한다.
        record = await denies(run.options, "Read", {
          file_path: join(world.configDir, "projects", "p", run.sessionId, "r.txt"),
        });
        yield result("끝");
        await run.drained;
      },
      { grants, conversationId: "11111111-2222-4333-8444-555555555555" },
      world,
    );
    expect(calls.options[0]?.tools).not.toContain("Bash");
    expect(calls.options[0]?.tools).not.toContain("PowerShell");
    expect([shell, web, record]).toEqual([true, false, false]);
    const sent = textOf(calls.received[0]) ?? "";
    expect(sent).toContain("열린 도메인: example.org");
    expect(sent).toContain("첫 지시");
  });

  it("훅과 콜백의 거절을 한 번씩만 refusals에 담는다", async () => {
    const world = await claudeWorld();
    const target = join(world.outside, "a.txt");
    const { outcome } = await turn(
      async function* (run) {
        yield init(run.sessionId);
        await run.next();
        for (let i = 0; i < 2; i++) {
          await denies(run.options, "Write", { file_path: target });
          await run.options.canUseTool?.(
            "Write",
            { file_path: target },
            {
              signal: new AbortController().signal,
              toolUseID: `toolu_${i}`,
              requestId: `r${i}`,
            },
          );
          await denies(run.options, "WebFetch", { url: "https://docs.python.org/3/" });
        }
        yield result("못 썼습니다");
        await run.drained;
      },
      {},
      world,
    );
    expect(outcome.outcome).toBe("done");
    expect(outcome.refusals).toEqual([
      { kind: "write", target },
      { kind: "network", target: "docs.python.org" },
    ]);
  });

  it("백그라운드 서브에이전트가 남으면 입력을 닫지 않고 두 답변을 모두 담는다", async () => {
    let closedEarly = true;
    const { outcome } = await turn(async function* (run) {
      yield init(run.sessionId);
      await run.next();
      yield tasks("local_agent");
      yield result("STARTED");
      await new Promise((resolve) => setTimeout(resolve, 300));
      closedEarly = run.inputClosed();
      yield tasks();
      yield init(run.sessionId);
      yield result("서브에이전트 보고", taskOrigin);
      await run.drained;
    });
    expect(closedEarly).toBe(false);
    expect(outcome.outcome).toBe("done");
    expect(outcome.text).toMatch(
      /^STARTED[\s\S]*\[백그라운드 작업이 끝난 뒤\][\s\S]*서브에이전트 보고/,
    );
  });

  it("끝나지 않는 셸은 10분 뒤에 끄고 답변에 적는다", async () => {
    const world = await claudeWorld();
    world.flags.push("child", "stubborn");
    let waited = 0;
    let finished = false;
    let closed = false;
    const fake = world.driver(async function* (run) {
      const { exited } = run.spawn();
      yield init(run.sessionId);
      await run.next();
      yield tasks("local_bash");
      await vi.waitFor(async () => expect(await world.pids()).toHaveLength(2), { timeout: 10_000 });
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
      });
      const started = Date.now();
      void run.drained.then(() => {
        waited = Date.now() - started;
        closed = true;
      });
      yield result("개발 서버를 띄웠습니다");
      await exited;
    });
    const outcome = fake.driver.runTurn(turnHarness(world.job).input).finally(() => {
      finished = true;
    });
    await drive(
      world,
      () => finished,
      4000,
      () => closed,
    );
    const done = await outcome;
    expect(done).toMatchObject({ outcome: "done" });
    expect(done.text).toContain("개발 서버를 띄웠습니다");
    expect(done.text).toContain("[끝나지 않은 백그라운드 명령 1개를 껐습니다]");
    expect(waited).toBeGreaterThanOrEqual(BACKGROUND_SHELL_MS);
    await expectGone(await world.pids());
  });

  it("result 뒤의 예외는 무시한다", async () => {
    const { outcome } = await turn(async function* (run) {
      yield init(run.sessionId);
      await run.next();
      yield result("끝냈습니다");
      throw new Error("Claude Code process exited with code 1");
    });
    expect(outcome).toMatchObject({ outcome: "done", text: "끝냈습니다", error: null });
  });

  it("없는 대화처럼 오류 result 뒤에 던지면 그 이유로 failed다", async () => {
    const message = "No conversation found with session ID: x";
    const { outcome } = await turn(
      async function* () {
        yield result("", {
          subtype: "error_during_execution",
          is_error: true,
          result: undefined,
          errors: [message],
        });
        throw new Error("process exited");
      },
      { conversationId: "x" },
    );
    expect(outcome).toMatchObject({ outcome: "failed", error: expect.stringContaining(message) });
  });

  it("result 없이 던지면 failed다", async () => {
    const { outcome, seen } = await turn(async function* (run) {
      yield init(run.sessionId);
      throw new Error("spawn EPERM");
    });
    expect(outcome).toMatchObject({ outcome: "failed", error: expect.stringContaining("EPERM") });
    expect(seen.steerable.at(-1) ?? null).toBeNull();
  });

  it("진행 상황과 고친 파일을 돌려준다", async () => {
    const world = await claudeWorld();
    const file = join(world.cwd, "a.ts");
    const { outcome, seen } = await turn(
      async function* (run) {
        yield init(run.sessionId);
        await run.next();
        yield assistant([toolUse("Write", { file_path: file })]);
        yield toolResult({ type: "create", filePath: file, structuredPatch: [] });
        yield result("썼습니다");
        await run.drained;
      },
      {},
      world,
    );
    expect(outcome.edited).toEqual([file]);
    expect(seen.progress.at(-1)).toMatchObject({ lastTool: "Write", toolCalls: 1 });
  });
});

describe("Claude stderr", { timeout: 30_000 }, () => {
  /** 가짜 claude가 stderr를 다 쓸 때까지 기다린다. 읽는 쪽이 없으면 다 쓰지 못한다. */
  async function ready(child: ReturnType<FakeRun["spawn"]>["child"]) {
    const signal = AbortSignal.timeout(10_000);
    await new Promise<void>((resolve, reject) => {
      child.stdout?.once("data", () => resolve());
      signal.addEventListener("abort", () => reject(new Error("stderr가 막혀 멈춤")));
    });
  }

  async function noisy(finish: boolean) {
    const world = await claudeWorld();
    world.flags.push("noisy");
    return turn(
      async function* (run) {
        const { child } = run.spawn();
        yield init(run.sessionId);
        await run.next();
        await ready(child);
        // 마지막 조각이 이쪽에 닿을 틈
        await sleep(300);
        if (finish) {
          yield result("끝냈습니다");
          await run.drained;
        }
      },
      {},
      world,
    );
  }

  it("1MB 넘게 써도 멈추지 않는다", async () => {
    expect((await noisy(true)).outcome).toMatchObject({ outcome: "done", text: "끝냈습니다" });
  });

  it("result 없이 끝나면 stderr의 끝부분을 이유에 담는다", async () => {
    const { outcome } = await noisy(false);
    expect(outcome.outcome).toBe("failed");
    expect(outcome.error).toContain("STDERR-TAIL-MARKER");
    expect(outcome.error?.length).toBeLessThan(6000);
  });
});

describe("Claude 늦게 시작한 턴", { timeout: 40_000 }, () => {
  it("입력을 닫은 뒤에 새 턴이 시작되면 끄지 않고 그 result를 기다린다", async () => {
    const world = await claudeWorld();
    world.flags.push("stubborn");
    let survived = false;
    const { outcome } = await turn(
      async function* (run) {
        const { exited } = run.spawn();
        yield init(run.sessionId);
        await run.next();
        yield result("본 답변");
        await run.drained;
        yield init(run.sessionId);
        yield assistant([toolUse("Write")]);
        // 입력을 닫고 5초 뒤에 끄는 시한을 넘긴다.
        await sleep(6500);
        survived = await alive((await world.pids())[0] as number);
        yield result("늦게 시작한 턴의 답", taskOrigin);
        await exited;
      },
      {},
      world,
    );
    expect(survived).toBe(true);
    expect(outcome.outcome).toBe("done");
    expect(outcome.text).toMatch(/^본 답변[\s\S]*늦게 시작한 턴의 답/);
    await expectGone(await world.pids());
  });

  it.each(["던지고", "조용히"])("새 턴이 result 없이 %s 끝나면 failed다", async (how) => {
    const { outcome } = await turn(async function* (run) {
      yield init(run.sessionId);
      await run.next();
      yield tasks("local_bash");
      yield result("앞의 답변");
      yield tasks();
      yield init(run.sessionId);
      yield assistant([toolUse("Bash")]);
      if (how === "던지고") throw new Error("Claude Code process exited with code 1");
    });
    expect(outcome).toMatchObject({ outcome: "failed", error: expect.stringMatching(/\S/) });
    expect(outcome.text).toContain("앞의 답변");
  });

  it("서브에이전트만 남고 1시간 동안 조용하면 본 답변을 남기고 끝낸다", async () => {
    const world = await claudeWorld();
    world.flags.push("child", "stubborn");
    let waited = 0;
    let finished = false;
    let closed = false;
    const fake = world.driver(async function* (run) {
      const { exited } = run.spawn();
      yield init(run.sessionId);
      await run.next();
      yield tasks("local_agent");
      await vi.waitFor(async () => expect(await world.pids()).toHaveLength(2), { timeout: 10_000 });
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
      });
      const started = Date.now();
      void run.drained.then(() => {
        waited = Date.now() - started;
        closed = true;
      });
      yield result("본 답변");
      await exited;
    });
    const outcome = fake.driver.runTurn(turnHarness(world.job).input).finally(() => {
      finished = true;
    });
    await drive(
      world,
      () => finished,
      4000,
      () => closed,
    );
    expect(closed, "입력을 닫지 않음").toBe(true);
    const done = await outcome;
    expect(done.outcome).toBe("done");
    expect(done.text).toContain("본 답변");
    expect(done.text).toMatch(/껐/);
    expect(waited).toBeGreaterThanOrEqual(60 * 60_000);
    expect(waited).toBeLessThan(70 * 60_000);
    await expectGone(await world.pids());
  });
});

describe("Claude 도는 중 지시", { timeout: 30_000 }, () => {
  async function steering(script: Script) {
    const world = await claudeWorld();
    const fake = world.driver(script);
    const harness = turnHarness(world.job);
    const outcome = fake.driver.runTurn(harness.input);
    const steer = await Promise.race([
      harness.steerable,
      outcome.then((done) => {
        throw new Error(`지시를 받기 전에 끝남: ${done.error}`);
      }),
    ]);
    return { ...fake, ...harness, steer, outcome };
  }

  it("같은 턴의 입력에 넣고, 확인되면 남기지 않는다. 끝난 뒤에는 false다", async () => {
    const { steer, outcome, calls, seen } = await steering(async function* (run) {
      yield init(run.sessionId);
      await run.next();
      yield assistant([toolUse("Bash")]);
      const added = await run.next();
      yield toolResult();
      yield result("둘 다 했습니다", { user_message_uuids: [added?.uuid] });
      await run.drained;
    });
    expect(await steer({ id: "a.json", text: "추가 지시" })).toBe(true);
    const done = await outcome;
    expect(done.outcome).toBe("done");
    expect(done.unconfirmed ?? []).toEqual([]);
    expect(calls.received.map(textOf)).toEqual(["첫 지시", "추가 지시"]);
    expect(seen.steerable.at(-1)).toBeNull();
    expect(await steer({ id: "b.json", text: "늦음" })).toBe(false);
  });

  it("확인 없이 CLI가 끝나면 지시의 id를 unconfirmed에 담는다", async () => {
    const { steer, outcome } = await steering(async function* (run) {
      yield init(run.sessionId);
      await run.next();
      yield assistant([toolUse("Bash")]);
      await run.next();
      yield result("앞의 일만 했습니다");
    });
    expect(await steer({ id: "a.json", text: "추가" })).toBe(true);
    expect(await outcome).toMatchObject({ outcome: "done", unconfirmed: ["a.json"] });
  });
});

describe("Claude 중단과 프로세스", { timeout: 40_000 }, () => {
  async function aborting(script: (world: World, ready: () => void) => Script) {
    const world = await claudeWorld();
    let ready!: () => void;
    const running = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const fake = world.driver(script(world, ready));
    const harness = turnHarness(world.job);
    const outcome = fake.driver.runTurn(harness.input);
    await running;
    harness.controller.abort();
    return { world, ...fake, ...harness, outcome: await outcome };
  }

  it("interrupt를 따르면 cancelled다. close는 부르지 않는다", async () => {
    const { outcome, calls, seen } = await aborting(
      (_, ready) =>
        async function* (run) {
          yield init(run.sessionId);
          await run.next();
          ready();
          await run.interrupted;
          yield result("", {
            subtype: "error_during_execution",
            is_error: true,
            terminal_reason: "aborted_tools",
          });
          throw new Error("aborted");
        },
    );
    expect(outcome.outcome).toBe("cancelled");
    expect(calls.interrupt).toBe(1);
    expect(calls.close).toBe(0);
    expect(calls.options[0]?.abortController?.signal.aborted ?? false).toBe(false);
    expect(seen.steerable.at(-1)).toBeNull();
  });

  it("interrupt 뒤에도 살아 있으면 자식까지 끈다", async () => {
    const { outcome, world, calls } = await aborting(
      (w, ready) =>
        async function* (run) {
          w.flags.push("child", "stubborn");
          const { exited } = run.spawn();
          yield init(run.sessionId);
          await run.next();
          await vi.waitFor(async () => expect(await w.pids()).toHaveLength(2), { timeout: 10_000 });
          ready();
          await exited;
          throw new Error("Claude Code process exited");
        },
    );
    expect(outcome.outcome).toBe("cancelled");
    expect(calls.interrupt).toBe(1);
    await expectGone(await world.pids());
  });

  it("중단하면 아직 보내지 않은 입력은 버린다", async () => {
    const world = await claudeWorld();
    const rest: (string | undefined)[] = [];
    let ready!: () => void;
    const running = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const fake = world.driver(
      async function* (run) {
        const input = run.prompt[Symbol.asyncIterator]();
        yield init(run.sessionId);
        await input.next();
        yield assistant([toolUse("Bash")]);
        ready();
        await run.interrupted;
        await sleep(200);
        for (;;) {
          const next = await Promise.race([input.next(), sleep(1000).then(() => null)]);
          if (next === null || next.done) break;
          rest.push(textOf(next.value));
        }
        yield result("", { subtype: "error_during_execution", is_error: true });
      },
      { manualInput: true },
    );
    const harness = turnHarness(world.job);
    const outcome = fake.driver.runTurn(harness.input);
    const steer = await harness.steerable;
    await running;
    // 넣지 못했다면 버릴 것도 없어 아래 단언이 뜻을 잃는다.
    expect(await steer({ id: "a.json", text: "중단 직전의 지시" })).toBe(true);
    harness.controller.abort();
    expect((await outcome).outcome).toBe("cancelled");
    expect(rest).toEqual([]);
  });

  it("interrupt의 답에 still_queued가 있으면 기다리지 않고 끈다", async () => {
    const world = await claudeWorld();
    world.flags.push("child", "stubborn");
    let ready!: () => void;
    const running = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const fake = world.driver(async function* (run) {
      const { exited } = run.spawn();
      yield init(run.sessionId);
      await run.next();
      await vi.waitFor(async () => expect(await world.pids()).toHaveLength(2), { timeout: 10_000 });
      run.receipt = { still_queued: ["queued-uuid"] };
      ready();
      await exited;
      throw new Error("Claude Code process exited");
    });
    const harness = turnHarness(world.job);
    let finished = false;
    const outcome = fake.driver.runTurn(harness.input).finally(() => {
      finished = true;
    });
    await running;
    // 가짜 시계를 넘기지 않으므로, 3초를 기다렸다 끄는 구현은 끝나지 못한다.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    harness.controller.abort();
    await drive(world, () => finished, 0);
    expect((await outcome).outcome).toBe("cancelled");
    await expectGone(await world.pids());
  });

  it("SDK가 spawn에 준 signal이 끊겨도 프로세스를 죽이지 않는다", async () => {
    // claude만 먼저 죽으면 자식을 찾을 수 없다.
    let survived = false;
    const world = await claudeWorld();
    world.flags.push("stubborn");
    await turn(
      async function* (run) {
        const { exited, signal } = run.spawn();
        yield init(run.sessionId);
        await run.next();
        await vi.waitFor(async () => expect(await world.pids()).toHaveLength(1), {
          timeout: 10_000,
        });
        signal.abort();
        await new Promise((resolve) => setTimeout(resolve, 500));
        survived = await alive((await world.pids())[0] as number);
        yield result("끝");
        await exited;
      },
      {},
      world,
    );
    expect(survived).toBe(true);
    await expectGone(await world.pids());
  });

  it("답한 뒤에도 claude가 끝나지 않으면 자식까지 끈다", async () => {
    const world = await claudeWorld();
    world.flags.push("child", "stubborn");
    const { outcome } = await turn(
      async function* (run) {
        const { exited } = run.spawn();
        yield init(run.sessionId);
        await run.next();
        await vi.waitFor(async () => expect(await world.pids()).toHaveLength(2), {
          timeout: 10_000,
        });
        yield result("끝냈습니다");
        await exited;
      },
      { grants: noGrants },
      world,
    );
    expect(outcome).toMatchObject({ outcome: "done", text: "끝냈습니다" });
    expect(world.launches.map(({ exe }) => exe)).toEqual([world.exe]);
    await expectGone(await world.pids());
  });
});
