// M16 명세(docs/m16-spec.md) 기반 테스트: 최근 활동(recent)과 모델의 글(message).
// 구현을 보지 않고 명세만 보고 썼다.
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import {
  addStep,
  clip,
  MESSAGE_CHARS,
  pickTarget,
  RECENT_STEPS,
  TARGET_CHARS,
} from "../src/engine/local/activity.js";
import { AgyOutput } from "../src/engine/local/agy/protocol.js";
import { TurnEvents as ClaudeTurnEvents } from "../src/engine/local/claude/turn-events.js";
import { TurnEvents as CodexTurnEvents } from "../src/engine/local/codex/turn-events.js";
import type { Progress, Step } from "../src/engine/types.js";
import { FakeClock, FakeEngine } from "./fake-engine.js";
import { connectTools, temporaryDir } from "./m2-fixtures.js";

/** 부를 때마다 1초씩 늘어나는 시계. 단계의 at이 처음 본 시각인지 가린다. */
function ticking(start = Date.parse("2026-12-18T02:30:00.000Z")) {
  let t = start;
  const now = () => {
    const iso = new Date(t).toISOString();
    t += 1000;
    return iso;
  };
  return { now, peek: () => new Date(t).toISOString() };
}

const step = (tool: string, target: string | null = null, at = "2026-12-18T00:00:00.000Z") =>
  ({ tool, target, at }) as Step;

describe("constants", () => {
  it("match the spec", () => {
    expect(RECENT_STEPS).toBe(5);
    expect(TARGET_CHARS).toBe(120);
    expect(MESSAGE_CHARS).toBe(300);
  });
});

describe("clip", () => {
  it("collapses whitespace runs including newlines and trims", () => {
    expect(clip("  a \n\n b\t\tc \r\n ", 100)).toBe("a b c");
  });

  it("keeps text exactly at the limit", () => {
    expect(clip("abcde", 5)).toBe("abcde");
  });

  it("cuts text over the limit to max - 1 chars plus an ellipsis", () => {
    const out = clip("abcdef", 5);
    expect(out).toBe("abcd…");
    expect(out?.length).toBe(5);
  });

  it("measures the limit after collapsing whitespace", () => {
    expect(clip("a    b", 3)).toBe("a b");
  });

  it("returns null for empty or whitespace-only text", () => {
    expect(clip("", 10)).toBeNull();
    expect(clip(" \n\t ", 10)).toBeNull();
  });
});

describe("addStep", () => {
  it("returns a new array and leaves the previous one alone", () => {
    const first = addStep(undefined, step("a"));
    expect(first).toEqual([step("a")]);
    const second = addStep(first, step("b"));
    expect(second).not.toBe(first);
    expect(first).toEqual([step("a")]);
    expect(second).toEqual([step("a"), step("b")]);
  });

  it("keeps the last 5, oldest first", () => {
    let recent: Step[] | undefined;
    for (const name of ["1", "2", "3", "4", "5", "6", "7"]) recent = addStep(recent, step(name));
    expect(recent?.map((s) => s.tool)).toEqual(["3", "4", "5", "6", "7"]);
  });
});

describe("pickTarget", () => {
  const keys = ["command", "file_path", "url"] as const;

  it("follows key priority, not object order", () => {
    expect(pickTarget({ url: "https://x", file_path: "/a", command: "ls" }, keys)).toBe("ls");
    expect(pickTarget({ url: "https://x", file_path: "/a" }, keys)).toBe("/a");
  });

  it("skips listed keys whose value is not a string", () => {
    expect(pickTarget({ command: 3, file_path: "/a" }, keys)).toBe("/a");
  });

  it("falls back to the first string value in object key order", () => {
    expect(pickTarget({ n: 1, first: "one", second: "two" }, keys)).toBe("one");
  });

  it("is null without any string value or for a non-object", () => {
    expect(pickTarget({ n: 1, ok: true }, keys)).toBeNull();
    expect(pickTarget({}, keys)).toBeNull();
    expect(pickTarget(null, keys)).toBeNull();
    expect(pickTarget(undefined, keys)).toBeNull();
    expect(pickTarget("command", keys)).toBeNull();
    expect(pickTarget(42, keys)).toBeNull();
  });

  it("clips to 120 chars", () => {
    const out = pickTarget({ command: `x${" y".repeat(200)}` }, keys);
    expect(out).toHaveLength(120);
    expect(out?.endsWith("…")).toBe(true);
    expect(pickTarget({ command: "a\n  b" }, keys)).toBe("a b");
  });
});

describe("Rin (AgyOutput)", () => {
  function rin() {
    const clock = ticking();
    const output = new AgyOutput(clock.now);
    const send = (update: object) =>
      output.push(
        JSON.stringify({ event: "step_update", step_update: { conversation_id: "c", ...update } }),
      );
    const tool = (index: number, name: string, parameters: object, state = "ACTIVE") =>
      send({
        step_index: index,
        state,
        step_type: "tool",
        tool_name: name,
        tool_info: { name, parameters },
      });
    const say = (index: number, delta?: string) =>
      send({
        step_index: index,
        state: "ACTIVE",
        step_type: "agent_response",
        ...(delta === undefined ? {} : { text_delta: delta }),
      });
    return { output, send, tool, say, clock };
  }

  it("adds one step per step_index with the target from CommandLine", () => {
    const { output, tool, clock } = rin();
    const at = clock.peek();
    tool(2, "run_command", { CommandLine: "npm test" });
    tool(2, "run_command", { CommandLine: "npm test" }, "DONE");
    expect(output.progress.recent).toEqual([{ tool: "run_command", target: "npm test", at }]);
  });

  it("keeps the time a step was first seen", () => {
    const { output, tool } = rin();
    tool(2, "run_command", { CommandLine: "npm test" });
    const first = output.progress.recent?.[0]?.at;
    tool(2, "run_command", { CommandLine: "npm test" }, "DONE");
    expect(output.progress.recent?.[0]?.at).toBe(first);
  });

  it("reads Path for file tools", () => {
    const { output, tool } = rin();
    tool(3, "read_file", { Path: "C:\\work\\src\\a.ts" });
    expect(output.progress.recent?.at(-1)).toMatchObject({
      tool: "read_file",
      target: "C:\\work\\src\\a.ts",
    });
  });

  it("prefers CommandLine over Path and Path over Url", () => {
    const { output, tool } = rin();
    tool(1, "x", { Url: "https://a", Path: "/p", CommandLine: "ls" });
    tool(2, "y", { Url: "https://a", Path: "/p" });
    expect(output.progress.recent?.map((s) => s.target)).toEqual(["ls", "/p"]);
  });

  it("falls back to the first string parameter for unknown names", () => {
    const { output, tool } = rin();
    tool(4, "manage_task", { Count: 2, Action: "create", TaskId: "t-1" });
    tool(5, "read_url", { Foo: 1 });
    expect(output.progress.recent).toMatchObject([
      { tool: "manage_task", target: "create" },
      { tool: "read_url", target: null },
    ]);
  });

  it("uses tool_info.name, then 'tool', when tool_name is missing", () => {
    const { output, send } = rin();
    send({ step_index: 1, state: "ACTIVE", step_type: "tool", tool_info: { name: "edit_file" } });
    send({ step_index: 2, state: "ACTIVE", step_type: "tool" });
    expect(output.progress.recent?.map((s) => s.tool)).toEqual(["edit_file", "tool"]);
    expect(output.progress.recent?.map((s) => s.target)).toEqual([null, null]);
  });

  it("keeps the last 5 of 6+ tool steps", () => {
    const { output, tool } = rin();
    for (let i = 1; i <= 7; i++) tool(i, "run_command", { CommandLine: `cmd ${i}` });
    expect(output.progress.recent?.map((s) => s.target)).toEqual([
      "cmd 3",
      "cmd 4",
      "cmd 5",
      "cmd 6",
      "cmd 7",
    ]);
  });

  it("gives a new recent array each time it changes", () => {
    const { output, tool } = rin();
    tool(1, "run_command", { CommandLine: "a" });
    const before = output.progress.recent;
    const snapshot = structuredClone(before);
    tool(2, "run_command", { CommandLine: "b" });
    expect(output.progress.recent).not.toBe(before);
    expect(before).toEqual(snapshot);
  });

  it("starts with an empty recent and a null message", () => {
    const { output } = rin();
    expect(output.progress.recent).toEqual([]);
    expect(output.progress.message ?? null).toBeNull();
  });

  it("joins text_delta chunks of one step and restarts on a new step_index", () => {
    const { output, say, tool } = rin();
    say(5, "테스트를 ");
    say(5, "돌리겠습니다.");
    expect(output.progress.message).toBe("테스트를 돌리겠습니다.");
    say(5);
    expect(output.progress.message).toBe("테스트를 돌리겠습니다.");
    tool(6, "run_command", { CommandLine: "npm test" });
    expect(output.progress.message).toBe("테스트를 돌리겠습니다.");
    say(7, "다 됐습니다.");
    expect(output.progress.message).toBe("다 됐습니다.");
    say(8);
    expect(output.progress.message).toBe("다 됐습니다.");
  });

  it("clips the message to 300 chars", () => {
    const { output, say } = rin();
    say(1, "가".repeat(200));
    say(1, "나".repeat(200));
    const message = output.progress.message;
    expect(message).toHaveLength(300);
    expect(message?.endsWith("…")).toBe(true);
    expect(message?.startsWith("가")).toBe(true);
  });

  it("does not change the existing tool counting", () => {
    const { output, tool, say } = rin();
    tool(1, "run_command", { CommandLine: "a" });
    tool(1, "run_command", { CommandLine: "a" }, "DONE");
    say(2, "hi");
    tool(3, "read_file", { Path: "/x" });
    expect(output.progress).toMatchObject({ toolCalls: 2, lastTool: "read_file" });
  });
});

describe("Codex TurnEvents", () => {
  const THREAD = "thr-1";
  function codex() {
    const clock = ticking();
    const events = new CodexTurnEvents(THREAD, clock.now);
    const send = (method: string, item: object, threadId = THREAD) =>
      events.accept(method, { threadId, turnId: "turn-1", item });
    return { events, send, clock };
  }
  const pwsh = (cmd: string) =>
    `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "${cmd.replaceAll('"', '\\"')}"`;
  const command = (id: string, actions: object[], cmd = pwsh("npm test")) => ({
    type: "commandExecution",
    id,
    command: cmd,
    commandActions: actions,
  });

  it("takes commandActions[].command over the wrapped command", () => {
    const { events, send, clock } = codex();
    const at = clock.peek();
    send("item/started", command("i1", [{ type: "unknown", command: "npm test" }]));
    expect(events.progress.recent).toEqual([{ tool: "commandExecution", target: "npm test", at }]);
  });

  it("joins several actions with ' && ' and skips empty ones", () => {
    const { events, send } = codex();
    send(
      "item/started",
      command("i1", [
        { type: "read", command: "cat a.txt" },
        { type: "unknown", command: "" },
        { type: "search", command: "rg foo" },
      ]),
    );
    expect(events.progress.recent?.[0]?.target).toBe("cat a.txt && rg foo");
  });

  it("falls back to command when commandActions is empty", () => {
    const { events, send } = codex();
    send("item/started", command("i1", [], "git status"));
    expect(events.progress.recent?.[0]?.target).toBe("git status");
  });

  it("joins fileChange paths with ', '", () => {
    const { events, send } = codex();
    send("item/started", {
      type: "fileChange",
      id: "f1",
      changes: [
        { path: "C:\\w\\a.ts", kind: "update" },
        { path: "C:\\w\\b.ts", kind: "add" },
      ],
    });
    expect(events.progress.recent?.[0]).toMatchObject({
      tool: "fileChange",
      target: "C:\\w\\a.ts, C:\\w\\b.ts",
    });
  });

  it("uses path for imageView and query for webSearch", () => {
    const { events, send } = codex();
    send("item/started", { type: "imageView", id: "v1", path: "C:\\w\\shot.png" });
    send("item/started", { type: "webSearch", id: "s1", query: "vitest docs" });
    expect(events.progress.recent).toMatchObject([
      { tool: "imageView", target: "C:\\w\\shot.png" },
      { tool: "webSearch", target: "vitest docs" },
    ]);
  });

  it("adds a step once even when the item completes", () => {
    const { events, send } = codex();
    const item = command("i1", [{ type: "unknown", command: "npm test" }]);
    send("item/started", item);
    send("item/completed", { ...item, status: "completed", exitCode: 0 });
    expect(events.progress.recent).toHaveLength(1);
  });

  it("counts tool items from a sub-agent thread too", () => {
    const { events, send } = codex();
    send("item/started", command("i1", [{ type: "unknown", command: "ls" }]), "thr-sub");
    expect(events.progress.recent?.[0]?.target).toBe("ls");
  });

  it("does not add steps for messages or reasoning", () => {
    const { events, send } = codex();
    send("item/started", { type: "agentMessage", id: "m1", text: "" });
    send("item/started", { type: "reasoning", id: "r1" });
    expect(events.progress.recent ?? []).toEqual([]);
  });

  it("keeps the last 5 steps", () => {
    const { events, send } = codex();
    for (let i = 1; i <= 6; i++)
      send("item/started", command(`i${i}`, [{ type: "unknown", command: `c${i}` }]));
    expect(events.progress.recent?.map((s) => s.target)).toEqual(["c2", "c3", "c4", "c5", "c6"]);
  });

  it("sets message from a commentary agentMessage on its own thread only", () => {
    const { events, send } = codex();
    send("item/completed", {
      type: "agentMessage",
      id: "m1",
      text: "테스트를  돌려\n보겠습니다.",
      phase: "commentary",
    });
    expect(events.progress.message).toBe("테스트를 돌려 보겠습니다.");
    send(
      "item/completed",
      { type: "agentMessage", id: "m2", text: "하위 에이전트 글", phase: "commentary" },
      "thr-sub",
    );
    expect(events.progress.message).toBe("테스트를 돌려 보겠습니다.");
    send("item/completed", {
      type: "agentMessage",
      id: "m3",
      text: "최종 답변",
      phase: "final_answer",
    });
    expect(events.progress.message).toBe("테스트를 돌려 보겠습니다.");
  });

  it("clips the message to 300 chars", () => {
    const { events, send } = codex();
    send("item/completed", {
      type: "agentMessage",
      id: "m1",
      text: "a".repeat(500),
      phase: "commentary",
    });
    expect(events.progress.message).toHaveLength(300);
  });

  it("gives a new progress object and recent array when updated", () => {
    const { events, send } = codex();
    send("item/started", command("i1", [{ type: "unknown", command: "a" }]));
    const before: Progress = events.progress;
    const recent = before.recent;
    send("item/started", command("i2", [{ type: "unknown", command: "b" }]));
    expect(events.progress).not.toBe(before);
    expect(events.progress.recent).not.toBe(recent);
    expect(recent).toHaveLength(1);
  });
});

describe("Claude TurnEvents", () => {
  let n = 0;
  const assistant = (content: object[], parent: string | null = null) =>
    ({
      type: "assistant",
      uuid: `u-${++n}`,
      session_id: "session-1",
      parent_tool_use_id: parent,
      message: { role: "assistant", content },
    }) as unknown as SDKMessage;
  const text = (t: string) => ({ type: "text", text: t });
  const use = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });

  function claude() {
    const clock = ticking();
    return { events: new ClaudeTurnEvents(clock.now), clock };
  }

  it("records tool_use with the command and the text as message", () => {
    const { events, clock } = claude();
    const at = clock.peek();
    events.accept(
      assistant([
        text("목록을 보겠습니다."),
        use("t1", "Bash", { command: "ls", description: "x" }),
      ]),
    );
    expect(events.progress.recent).toEqual([{ tool: "Bash", target: "ls", at }]);
    expect(events.progress.message).toBe("목록을 보겠습니다.");
  });

  it("reads file_path, notebook_path, url, description and skill", () => {
    const { events } = claude();
    events.accept(
      assistant([
        use("t1", "Read", { file_path: "C:\\w\\a.ts", limit: 10 }),
        use("t2", "NotebookEdit", { notebook_path: "/n.ipynb", new_source: "x" }),
        use("t3", "WebFetch", { prompt: "요약", url: "https://example.com" }),
        use("t4", "Agent", { prompt: "긴 지시", description: "검토" }),
        use("t5", "Skill", { skill: "pdf" }),
      ]),
    );
    expect(events.progress.recent?.map((s) => [s.tool, s.target])).toEqual([
      ["Read", "C:\\w\\a.ts"],
      ["NotebookEdit", "/n.ipynb"],
      ["WebFetch", "https://example.com"],
      ["Agent", "검토"],
      ["Skill", "pdf"],
    ]);
  });

  it("prefers command over description", () => {
    const { events } = claude();
    events.accept(assistant([use("t1", "PowerShell", { description: "d", command: "dir" })]));
    expect(events.progress.recent?.[0]?.target).toBe("dir");
  });

  it("counts sub-agent tool_use but not sub-agent text", () => {
    const { events } = claude();
    events.accept(assistant([text("하위 에이전트에게 맡깁니다."), use("t1", "Agent", {})]));
    events.accept(
      assistant([text("하위 에이전트의 글"), use("t2", "Grep", { pattern: "foo" })], "t1"),
    );
    expect(events.progress.recent?.map((s) => s.tool)).toEqual(["Agent", "Grep"]);
    expect(events.progress.recent?.[1]?.target).toBe("foo");
    expect(events.progress.message).toBe("하위 에이전트에게 맡깁니다.");
  });

  it("uses the last text block of a message", () => {
    const { events } = claude();
    events.accept(assistant([text("첫 글"), use("t1", "Bash", { command: "ls" }), text("끝 글")]));
    expect(events.progress.message).toBe("끝 글");
  });

  it("keeps the message when a later message has no text", () => {
    const { events } = claude();
    events.accept(assistant([text("먼저")]));
    events.accept(assistant([use("t1", "Bash", { command: "ls" })]));
    expect(events.progress.message).toBe("먼저");
  });

  it("clips a long text to 300 chars", () => {
    const { events } = claude();
    events.accept(assistant([text(`시작\n\n${"글".repeat(400)}`)]));
    const message = events.progress.message;
    expect(message).toHaveLength(300);
    expect(message?.startsWith("시작 글")).toBe(true);
    expect(message?.endsWith("…")).toBe(true);
  });

  it("keeps the last 5 tool calls", () => {
    const { events } = claude();
    for (let i = 1; i <= 6; i++)
      events.accept(assistant([use(`t${i}`, "Bash", { command: `c${i}` })]));
    expect(events.progress.recent?.map((s) => s.target)).toEqual(["c2", "c3", "c4", "c5", "c6"]);
  });

  it("falls back to the first string value for unknown inputs", () => {
    const { events } = claude();
    events.accept(assistant([use("t1", "mcp__x__y", { n: 1, name: "a", other: "b" })]));
    events.accept(assistant([use("t2", "TodoWrite", { todos: [] })]));
    expect(events.progress.recent?.map((s) => s.target)).toEqual(["a", null]);
  });
});

describe("status and wait tools", () => {
  async function setup() {
    const engine = new FakeEngine();
    const call = await connectTools(engine, {
      clock: new FakeClock(),
      waitPollMs: 250,
      companyHome: await temporaryDir(),
      rolesDir: await temporaryDir(),
    });
    const { jobId } = await engine.start({
      provider: "gemini",
      prompt: "x",
      cwd: process.cwd(),
      network: { domains: [] },
    });
    return { engine, call, jobId };
  }

  const recent: Step[] = [
    { tool: "run_command", target: "npm test", at: "2026-12-18T02:30:01.000Z" },
  ];
  const message = "테스트를 돌려 실패한 곳을 확인하겠습니다.";

  it("status shows recent and message when set", async () => {
    const { engine, call, jobId } = await setup();
    engine.setStatus(jobId, {
      progress: {
        lastTool: "run_command",
        toolCalls: 1,
        lastActivityAt: "2026-12-18T02:30:01.000Z",
        recent,
        message,
      },
    });
    const { isError, data } = await call("status", { job_id: jobId });
    expect(isError).toBe(false);
    expect((data?.progress as Record<string, unknown>)?.recent).toEqual(recent);
    expect((data?.progress as Record<string, unknown>)?.message).toBe(message);
  });

  it("status shows an empty recent and null message for a driver that saw nothing", async () => {
    const { engine, call, jobId } = await setup();
    engine.setStatus(jobId, {
      progress: { lastTool: null, toolCalls: 0, lastActivityAt: null, recent: [], message: null },
    });
    const { data } = await call("status", { job_id: jobId });
    expect(data?.progress).toMatchObject({ recent: [], message: null });
  });

  it("status shows null recent and message when progress lacks them", async () => {
    const { engine, call, jobId } = await setup();
    engine.setStatus(jobId, {
      progress: { lastTool: "x", toolCalls: 1, lastActivityAt: "2026-12-18T02:30:01.000Z" },
    });
    const { data } = await call("status", { job_id: jobId });
    expect(data?.progress).toMatchObject({ recent: null, message: null });
  });

  it("status keeps the last turn's values on a finished job", async () => {
    const { engine, call, jobId } = await setup();
    engine.finish(jobId, "끝");
    engine.setStatus(jobId, {
      progress: { lastTool: "run_command", toolCalls: 1, lastActivityAt: null, recent, message },
    });
    const { data } = await call("status", { job_id: jobId });
    expect(data?.progress).toMatchObject({ recent, message });
  });

  it("wait output does not include recent or message", async () => {
    const { engine, call, jobId } = await setup();
    engine.setStatus(jobId, {
      health: "active",
      elapsedMs: 1000,
      typicalMs: null,
      progress: { lastTool: "run_command", toolCalls: 1, lastActivityAt: null, recent, message },
    });
    const { isError, data } = await call("wait", { job_ids: [jobId], timeout_seconds: 1 });
    expect(isError).toBe(false);
    expect(data?.still_running).toEqual([jobId]);
    const out = JSON.stringify(data);
    expect(out).not.toContain("recent");
    expect(out).not.toContain("npm test");
    expect(out).not.toContain(message);
  });
});
