// M9 명세 7절의 옵션, 지시문, 입력 스트림, 입력을 닫는 시점, 결과.
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildOptions,
  DEFAULT_MODEL,
  type OptionsInput,
  parseEffort,
  turnPrompt,
} from "../src/engine/local/claude/options.js";
import { TurnEvents } from "../src/engine/local/claude/turn-events.js";
import {
  BACKGROUND_SHELL_MS,
  FOLLOW_UP_MS,
  UNCONFIRMED_MS,
} from "../src/engine/local/claude/turn-timing.js";
import { UserInput } from "../src/engine/local/claude/user-input.js";
import type { JobRecord } from "../src/engine/local/job-store.js";
import type { Grants } from "../src/engine/types.js";
import {
  assistant,
  init,
  noGrants,
  result,
  taskOrigin,
  tasks,
  textOf,
  toolResult,
  toolUse,
} from "./m9-claude-fixtures.js";

const job: JobRecord = {
  id: "vc-00000000-0000-4000-8000-000000000000",
  provider: "claude",
  model: null,
  thinking: null,
  mode: "acceptEdits",
  cwd: "/work/project",
  systemPrompt: "역할 지시문",
  title: null,
  cliVersion: null,
  createdAt: "2026-12-17T00:00:00.000Z",
  grants: noGrants,
};

const permissions = { hooks: {}, canUseTool: async () => ({ behavior: "deny", message: "" }) };
const input: OptionsInput = {
  job,
  grants: noGrants,
  conversation: { id: "session-1", resume: false },
  effort: "low",
  exe: "/clis/claude.exe",
  env: { CLAUDE_CONFIG_DIR: "/config" },
  permissions: permissions as OptionsInput["permissions"],
  spawn: () => {
    throw new Error("쓰지 않음");
  },
};
const folders: Grants["folders"] = [
  { path: "/extra/write", access: "write" },
  { path: "/extra/read", access: "read" },
];
const opened: Grants = { folders, domains: ["a.com", "b.com"] };

const closedTools = [
  "Task",
  "TaskStop",
  "Bash",
  "PowerShell",
  "Read",
  "Write",
  "Edit",
  "NotebookEdit",
  "Glob",
  "Grep",
  "Skill",
];
const openTools = ["Task", "Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep", "WebFetch"];
const sorted = (list: unknown) => [...(list as string[])].sort();

describe("buildOptions", () => {
  const common = {
    model: DEFAULT_MODEL,
    effort: "low",
    cwd: "/work/project",
    env: { CLAUDE_CONFIG_DIR: "/config" },
    pathToClaudeCodeExecutable: "/clis/claude.exe",
    permissionMode: "acceptEdits",
    settingSources: ["project"],
    strictMcpConfig: true,
    mcpServers: {},
    settingsDelivery: "initialize",
    systemPrompt: { type: "preset", preset: "claude_code", append: "역할 지시문" },
    canUseTool: permissions.canUseTool,
    hooks: permissions.hooks,
  };

  it("닫힌 일", () => {
    const options = buildOptions({ ...input, grants: { folders, domains: [] } });
    expect(options).toMatchObject(common);
    expect(sorted(options.tools)).toEqual(sorted(closedTools));
    expect(sorted(options.disallowedTools)).toEqual(["WebFetch", "WebSearch"]);
    expect(sorted(options.allowedTools)).toEqual(["Bash", "PowerShell"]);
    expect(options.settings).toEqual({ autoMemoryEnabled: false });
    expect(options.additionalDirectories).toEqual(["/extra/write"]);
    expect(options).toMatchObject({ sessionId: "session-1" });
    expect(options.resume).toBeUndefined();
  });

  it("연 일에는 셸이 없고 프로젝트 훅을 끈다", () => {
    const options = buildOptions({ ...input, grants: opened });
    expect(options).toMatchObject(common);
    expect(sorted(options.tools)).toEqual(sorted(openTools));
    expect(sorted(options.disallowedTools)).toEqual(["Bash", "Monitor", "PowerShell", "WebSearch"]);
    expect(options.allowedTools ?? []).toEqual([]);
    expect(options.settings).toEqual({
      autoMemoryEnabled: false,
      disableAllHooks: true,
      disableSkillShellExecution: true,
    });
    expect(options.additionalDirectories).toEqual(["/extra/write"]);
  });

  it("맡긴 뒤에 도메인을 연 일도 연 일이다", () => {
    const options = buildOptions({
      ...input,
      job: { ...job, grants: noGrants },
      grants: { folders: [], domains: ["a.com"] },
      conversation: { id: "session-1", resume: true },
    });
    expect(sorted(options.tools)).toEqual(sorted(openTools));
    expect(options.allowedTools ?? []).toEqual([]);
  });

  it("이어 하기는 resume만 다르고 권한 옵션이 같다", () => {
    const first = buildOptions({ ...input, grants: opened });
    const next = buildOptions({
      ...input,
      grants: opened,
      conversation: { id: "session-1", resume: true },
    });
    expect(next.resume).toBe("session-1");
    expect(next.sessionId).toBeUndefined();
    const { sessionId: _, ...a } = first;
    const { resume: __, ...b } = next;
    expect({ ...b, spawnClaudeCodeProcess: null }).toEqual({ ...a, spawnClaudeCodeProcess: null });
  });

  it("맡길 때 준 모델을 쓰고 사고 수준을 생략하면 주지 않는다", () => {
    const options = buildOptions({
      ...input,
      job: { ...job, model: "claude-haiku-5-5" },
      effort: undefined,
    });
    expect(options.model).toBe("claude-haiku-5-5");
    expect(options.effort).toBeUndefined();
  });
});

describe("parseEffort", () => {
  it.each(["low", "medium", "high", "xhigh", "max"])("%s를 받는다", (effort) => {
    expect(parseEffort(effort)).toEqual({ ok: true, effort });
  });

  it("null은 주지 않은 것이다", () => {
    expect(parseEffort(null)).toEqual({ ok: true, effort: undefined });
  });

  it.each(["ultra", "none", "minimal", "hihg"])("%s는 거절한다", (effort) => {
    expect(parseEffort(effort)).toEqual({ ok: false, reason: expect.stringContaining("high") });
  });
});

describe("turnPrompt", () => {
  it("닫힌 일의 지시문은 그대로다", () => {
    expect(turnPrompt("할 일", { folders, domains: [] })).toBe("할 일");
  });

  it("연 일은 웹을 읽는 방법과 열린 도메인을 앞에 붙인다", () => {
    const prompt = turnPrompt("할 일", opened);
    expect(
      prompt.startsWith(
        "[웹 페이지는 Agent 도구로 web-fetch 서브에이전트에게 맡겨 읽는다. 직접 WebFetch를 부르면 실패한다. 열린 도메인: a.com, b.com]",
      ),
    ).toBe(true);
    expect(prompt.endsWith("할 일")).toBe(true);
  });
});

describe("UserInput", () => {
  it("넣은 순서와 uuid대로 내보내고 닫은 뒤에는 넣지 않는다", async () => {
    const stream = new UserInput();
    const first = stream.push("첫 지시");
    const received: SDKUserMessage[] = [];
    const reading = (async () => {
      for await (const message of stream) received.push(message);
    })();
    await vi.waitFor(() => expect(received).toHaveLength(1));
    const second = stream.push("추가 지시");
    const third = stream.push("마지막");
    stream.close();
    stream.close();
    expect(stream.push("늦은 지시")).toBeNull();
    await reading;

    expect(received.map(textOf)).toEqual(["첫 지시", "추가 지시", "마지막"]);
    expect(received.map(({ uuid }) => uuid)).toEqual([first, second, third]);
    expect(new Set([first, second, third]).size).toBe(3);
    for (const message of received) {
      expect(message).toMatchObject({ type: "user", parent_tool_use_id: null });
      // now는 도는 턴을 끊고 later는 턴이 끝난 뒤에 처리한다(실측).
      expect(["now", "later"]).not.toContain(message.priority);
    }
  });
});

describe("TurnEvents", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-12-17T00:00:00.000Z");
  });
  afterEach(() => vi.useRealTimers());

  const events = (...messages: SDKMessage[]) => {
    const target = new TurnEvents(() => new Date().toISOString());
    for (const message of messages) target.accept(message);
    return target;
  };
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const text = assistant([{ type: "text", text: "답" }]);

  describe("endPlan", () => {
    /** 더 기다릴 시간. 아직 끝낼 수 없으면 null */
    const wait = (target: TurnEvents) => target.endPlan()?.ms ?? null;

    it("본 답변을 받기 전에는 끝내지 않는다", () => {
      expect(wait(events())).toBeNull();
      expect(wait(events(init(), text, toolResult()))).toBeNull();
      expect(wait(events(init(), result("뒤의 것", taskOrigin)))).toBeNull();
    });

    it("본 답변 뒤 할 일이 없으면 바로 끝내고 적을 것도 없다", () => {
      const plan = events(init(), text, result("답")).endPlan();
      expect(plan?.ms).toBe(0);
      expect(plan?.notice).toBeUndefined();
    });

    it.each([
      ["init", init()],
      ["assistant", text],
    ])("result 뒤에 %s가 오면 새 턴이 도는 중이다", (_, message) => {
      const target = events(init(), result("답"), message);
      expect(wait(target)).toBeNull();
      target.accept(result("뒤의 답", taskOrigin));
      expect(wait(target)).toBe(0);
    });

    it.each([["local_agent"], ["local_agent", "local_bash"]])(
      "서브에이전트가 남으면 마지막 메시지부터 1시간 뒤에 남은 작업을 모두 끈다 (%#)",
      (...types) => {
        const target = events(init(), tasks(...types), result("STARTED"));
        later(BACKGROUND_SHELL_MS * 2);
        expect(wait(target)).toBe(60 * 60_000 - BACKGROUND_SHELL_MS * 2);
        later(60 * 60_000 - BACKGROUND_SHELL_MS * 2);
        expect(wait(target)).toBe(0);
        expect(target.endPlan()?.notice).toBe(
          `[1시간 동안 응답이 없는 백그라운드 작업 ${types.length}개를 껐습니다]`,
        );
      },
    );

    it("남은 셸은 마지막 result부터 10분까지만 기다리고 끈 개수를 적는다", () => {
      const target = events(init(), tasks("local_bash"));
      later(60_000);
      target.accept(result("STARTED"));
      expect(wait(target)).toBe(BACKGROUND_SHELL_MS);
      later(4 * 60_000);
      expect(wait(target)).toBe(BACKGROUND_SHELL_MS - 4 * 60_000);
      later(BACKGROUND_SHELL_MS);
      expect(wait(target)).toBe(0);
      expect(target.endPlan()?.notice).toContain("백그라운드 명령 1개를 껐습니다");
    });

    it("result 뒤에 작업이 끝나면 claude가 다시 부르는지 기다린다", () => {
      const target = events(init(), tasks("local_bash"), result("STARTED"), tasks());
      expect(wait(target)).toBe(FOLLOW_UP_MS);
    });

    it("그 턴에서 작업이 끝났으면 result 뒤에도 잠깐 기다린다", () => {
      const target = events(init(), tasks("local_bash"), tasks(), result("답"));
      expect(wait(target)).toBeGreaterThanOrEqual(FOLLOW_UP_MS);
    });

    it("셸의 10분은 작업 목록이 바뀐 때부터 다시 잰다", () => {
      const target = events(init(), tasks("local_bash", "local_agent"), result("STARTED"));
      later(BACKGROUND_SHELL_MS + 60_000);
      target.accept(tasks("local_bash"));
      expect(wait(target)).toBe(BACKGROUND_SHELL_MS);
      later(60_000);
      expect(wait(target)).toBe(BACKGROUND_SHELL_MS - 60_000);
    });

    it("ambient 작업은 세지 않는다", () => {
      const ambient = {
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "a", task_type: "local_agent", ambient: true }],
      } as unknown as SDKMessage;
      expect(wait(events(init(), ambient, result("답")))).toBe(0);
    });

    it("확인되지 않은 지시가 있으면 기다리고, 남은 작업이 앞선다", () => {
      const target = events(init(), result("답"));
      target.sent("u1");
      expect(wait(target)).toBe(UNCONFIRMED_MS);
      target.accept(tasks("local_agent"));
      expect(wait(target)).not.toBe(UNCONFIRMED_MS);
    });

    it("origin이 human인 result는 본 답변이다", () => {
      const target = events(init(), result("답", { origin: { kind: "human" } }));
      expect(wait(target)).toBe(0);
      expect(target.finish("")).toEqual({ ok: true, text: "답" });
    });
  });

  describe("넣은 지시의 확인", () => {
    it.each([
      ["assistant", assistant([], { user_message_uuids: ["u1"] })],
      ["result", result("답", { user_message_uuids: ["u1"] })],
    ])("%s의 user_message_uuids에 있으면 들어간 것이다", (_, message) => {
      const target = events(init());
      target.sent("u1");
      expect(target.unconfirmed()).toEqual(["u1"]);
      target.accept(message);
      expect(target.unconfirmed()).toEqual([]);
    });

    it("그 칸에 없으면 도구 결과가 오가도 확인되지 않은 것이다", () => {
      const target = events(init(), text, toolResult());
      target.sent("u1");
      for (const message of [toolResult(), text, result("답")]) target.accept(message);
      expect(target.unconfirmed()).toEqual(["u1"]);
    });
  });

  describe("결과", () => {
    it("뒤에 온 답변이 본 답변을 덮지 않고 순서대로 붙는다", () => {
      const done = events(
        init(),
        result("본 답변"),
        result("첫 알림", taskOrigin),
        result("둘째 알림", taskOrigin),
      ).finish("");
      expect(done).toMatchObject({ ok: true });
      const answer = done.ok ? done.text : "";
      expect(answer.startsWith("본 답변")).toBe(true);
      expect(answer).toContain("\n\n[백그라운드 작업이 끝난 뒤]");
      expect(answer.indexOf("첫 알림")).toBeGreaterThan(answer.indexOf("[백그라운드"));
      expect(answer.indexOf("둘째 알림")).toBeGreaterThan(answer.indexOf("첫 알림"));
    });

    it("task-notification이 아닌 result 중 마지막이 본 답변이다", () => {
      const done = events(init(), result("중간"), result("최종")).finish("");
      expect(done).toEqual({ ok: true, text: "최종" });
    });

    it("뒤의 것이 실패해도 본 답변은 남는다", () => {
      const done = events(
        init(),
        result("본 답변"),
        result("API Error", { ...taskOrigin, is_error: true }),
      ).finish("process exited");
      expect(done).toMatchObject({ ok: true, text: expect.stringContaining("본 답변") });
    });

    it("subtype이 success여도 is_error면 실패다", () => {
      const done = events(
        init(),
        result("There's an issue with the selected model", {
          is_error: true,
          api_error_status: 404,
        }),
      ).finish("");
      expect(done).toEqual({ ok: false, error: expect.stringContaining("모델") });
    });

    it("로그인이 안 됐으면 로그인을 안내한다", () => {
      const done = events(
        init(),
        assistant([{ type: "text", text: "Not logged in · Please run /login" }], {
          error: "authentication_failed",
        }),
        result("Not logged in · Please run /login", { is_error: true }),
      ).finish("");
      expect(done).toEqual({
        ok: false,
        error: expect.stringMatching(/로그인.*같은 작업에 steer로 이어서 시키세요/),
      });
    });

    it("사용량 한도는 그렇게 알린다", () => {
      const done = events(
        init(),
        assistant([{ type: "text", text: "You've hit your limit" }], { error: "rate_limit" }),
        result("You've hit your limit · resets 5pm", { is_error: true, api_error_status: 429 }),
      ).finish("");
      expect(done).toEqual({
        ok: false,
        error:
          "Claude 사용량 한도에 도달했습니다. 한도가 풀린 뒤 같은 작업에 steer로 이어서 시키세요.",
      });
    });

    it("다른 실패는 원문을 담는다", () => {
      const message = "No conversation found with session ID: x";
      const done = events(
        result("", {
          subtype: "error_during_execution",
          is_error: true,
          result: undefined,
          errors: [message],
        }),
      ).finish("");
      expect(done).toEqual({ ok: false, error: expect.stringContaining(message) });
    });

    it("result가 없으면 failure를 이유로 삼아 실패한다", () => {
      const done = events(init(), text).finish("claude exited with code 7");
      expect(done).toEqual({ ok: false, error: expect.stringContaining("code 7") });
    });

    it("본 답변이 비어 있으면 실패다", () => {
      expect(events(init(), result("")).finish("")).toMatchObject({ ok: false });
      expect(events(init(), result("뒤", taskOrigin)).finish("")).toMatchObject({ ok: false });
    });
  });

  it("NotebookEdit으로 고친 파일도 edited에 넣고, 실패한 것은 뺀다", () => {
    const notebook = (notebook_path: string, extra: object = {}) =>
      toolResult({
        notebook_path,
        new_source: "1",
        cell_type: "code",
        language: "python",
        edit_mode: "replace",
        original_file: "{}",
        updated_file: "{}",
        ...extra,
      });
    const target = events(
      init(),
      notebook("/p/a.ipynb"),
      notebook("/p/failed.ipynb", { error: "Cell not found" }),
    );
    expect([...target.edited]).toEqual(["/p/a.ipynb"]);
  });

  it("대화 ID, 진행 상황, 파일 도구로 고친 파일을 모은다", () => {
    const patch = (filePath: string) => ({ filePath, structuredPatch: [] });
    const target = events(
      init("session-9"),
      assistant([toolUse("Write"), toolUse("Agent")]),
      assistant([toolUse("Edit")], { parent_tool_use_id: "toolu_agent" }),
      toolResult(patch("/p/a.ts")),
      toolResult(patch("/p/b.ts"), "toolu_agent"),
      toolResult(patch("/p/a.ts")),
      toolResult({ type: "text", file: { filePath: "/p/read.ts" } }),
      toolResult({ filePath: "/p/only-path.ts" }),
      toolResult("Error: nope"),
    );
    expect(target.conversationId).toBe("session-9");
    expect([...target.edited].sort()).toEqual(["/p/a.ts", "/p/b.ts"]);
    expect(target.progress).toMatchObject({
      toolCalls: 3,
      lastTool: "Edit",
      lastActivityAt: "2026-12-17T00:00:00.000Z",
    });
  });
});
