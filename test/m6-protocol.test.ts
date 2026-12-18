import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { AgyDriver } from "../src/engine/local/agy/driver.js";
import {
  AgyOutput,
  buildArgs,
  buildSettings,
  parseRefusals,
  promptLine,
  resolveModel,
} from "../src/engine/local/agy/protocol.js";
import { AGENT_FILE } from "../src/engine/local/agy/worker-home.js";
import { temporaryDir } from "./m2-fixtures.js";

const cwd = resolve("project");
const configDirs = [".agents", "_agents", ".agent", "_agent"];

function fileRule(action: "read" | "write", path: string) {
  return `${action}_file(${path.replaceAll("\\", "/")})`;
}

describe("Rin configuration", () => {
  it("keeps the sandbox on and grants only the requested access", () => {
    const read = resolve("읽기");
    const write = resolve("작업 자료");
    const protectedPaths = [join(cwd, "dist"), join(cwd, "node_modules")];
    const settings = buildSettings(
      cwd,
      {
        folders: [
          { path: read, access: "read" },
          { path: write, access: "write" },
        ],
        domains: ["example.org"],
      },
      protectedPaths,
    );
    expect(settings).toMatchObject({
      enableTerminalSandbox: true,
      toolPermission: "proceed-in-sandbox",
    });
    expect([...settings.permissions.allow].sort()).toEqual(
      [
        fileRule("read", read),
        fileRule("read", write),
        fileRule("write", write),
        "read_url(example.org)",
      ].sort(),
    );
    const denied = [...configDirs.map((name) => join(cwd, name)), ...protectedPaths];
    expect([...settings.permissions.deny].sort()).toEqual(
      denied.map((path) => fileRule("write", path)).sort(),
    );
  });

  it("starts closed without extra grants and protects all four configuration directories", () => {
    const { permissions } = buildSettings(cwd, { folders: [], domains: [] }, []);
    expect(permissions.allow).toEqual([]);
    expect([...permissions.deny].sort()).toEqual(
      configDirs.map((name) => fileRule("write", join(cwd, name))).sort(),
    );
  });

  it("limits the main agent to file and shell tools", () => {
    const config = parse(AGENT_FILE.split(/^---\s*$/m)[1] ?? "");
    expect(config).toMatchObject({ name: "rin", mainAgent: true, subagent: false });
    expect(config.tools).toEqual(
      expect.arrayContaining(["view_file", "write_to_file", "run_command"]),
    );
    const allowed = [
      "view_file",
      "list_dir",
      "find_by_name",
      "grep_search",
      "write_to_file",
      "replace_file_content",
      "multi_replace_file_content",
      "run_command",
      "command_status",
      "send_command_input",
    ];
    for (const tool of config.tools) expect(allowed).toContain(tool);
  });

  it("accepts only sandbox mode, including by default", async () => {
    const driver = new AgyDriver(await temporaryDir());
    expect(driver.provider).toBe("gemini");
    for (const mode of [undefined, "sandbox"])
      expect(driver.checkMode(mode)).toEqual({ ok: true, mode: "sandbox" });
    expect(driver.checkMode("accept-edits")).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/\S/),
    });
  });

  it.each([
    [null, null, "gemini-4-neon-high"],
    [null, "low", "gemini-4-neon-low"],
    ["gemini-4-neon-low", null, "gemini-4-neon-low"],
    ["gemini-4-neon-high", "low", "gemini-4-neon-low"],
    ["gemini-4-neon-low", "high", "gemini-4-neon-high"],
  ])("resolves model %s and thinking %s", (model, thinking, expected) => {
    expect(resolveModel(model, thinking)).toBe(expected);
  });

  it.each([null, "session-2"])(
    "passes stream formats, settings and conversation %s",
    (conversationId) => {
      const settings = buildSettings(cwd, { folders: [], domains: [] }, []);
      const args = buildArgs({ settings, model: "gemini-4-neon-high", conversationId });
      function value(option: string) {
        expect(args).toContain(option);
        return args[args.indexOf(option) + 1];
      }
      expect(value("--agent")).toBe("rin");
      expect(value("--mode")).toBe("accept-edits");
      expect(value("--input-format")).toBe("stream-json");
      expect(value("--output-format")).toBe("stream-json");
      expect(JSON.parse(value("--settings") ?? "")).toEqual(settings);
      if (conversationId) expect(value("--conversation")).toBe(conversationId);
      else expect(args).not.toContain("--conversation");
    },
  );

  it.each([null, "역할 설명\n두 번째 줄"])("encodes one user event with role %s", (role) => {
    const prompt = `한글 "따옴표"\r\n다음 줄\n${"긴 지시".repeat(10000)}`;
    const line = promptLine(prompt, role);
    expect(line.split("\n")).toHaveLength(2);
    expect(line.endsWith("\n")).toBe(true);
    const event = JSON.parse(line);
    expect(event.event).toBe("user");
    const content = event.message.content;
    if (role) {
      expect(content.startsWith(role)).toBe(true);
      expect(content.endsWith(prompt)).toBe(true);
    } else expect(content).toBe(prompt);
  });
});

function result(status: string, response: string) {
  return JSON.stringify({ event: "result", result: { conversation_id: "cid", status, response } });
}

describe("AgyOutput", () => {
  it("reads a successful answer and conversation ID", () => {
    const output = new AgyOutput();
    output.push(result("SUCCESS", "한글\n답변"));
    expect(output.finish("")).toEqual({ ok: true, text: "한글\n답변" });
    expect(output.conversationId).toBe("cid");
  });

  it("includes the start of stderr when SUCCESS has no answer", () => {
    const output = new AgyOutput();
    output.push(result("SUCCESS", ""));
    expect(output.finish(`진단 시작\n${"x".repeat(5000)}`)).toMatchObject({
      ok: false,
      error: expect.stringContaining("진단 시작"),
    });
  });

  it.each([
    ["ERROR with text", [result("ERROR", "partial")]],
    ["missing result", [JSON.stringify({ event: "init", conversation_id: "cid" })]],
    ["broken output without a result", ['{"event":']],
  ] as const)("rejects %s", (_label, lines) => {
    const output = new AgyOutput();
    for (const line of lines) output.push(line);
    expect(output.finish("")).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) });
  });

  it("accepts an intact SUCCESS result even if another line was broken", () => {
    const output = new AgyOutput();
    for (const line of ['{"event":', result("SUCCESS", "answer")]) output.push(line);
    expect(output.finish("")).toEqual({ ok: true, text: "answer" });
  });

  it("counts calls by step, including repeated calls of the same tool", () => {
    const now = "2026-12-16T05:00:00Z";
    const output = new AgyOutput(() => now);
    function step(index: number, tool: string, state: string) {
      output.push(
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "cid",
            step_index: index,
            step_type: "tool",
            tool_name: tool,
            state,
          },
        }),
      );
    }
    step(1, "list_dir", "RUNNING");
    expect(output.conversationId).toBe("cid");
    step(1, "list_dir", "DONE");
    step(2, "list_dir", "DONE");
    step(3, "view_file", "RUNNING");
    expect(output.progress).toMatchObject({
      toolCalls: 3,
      lastTool: "view_file",
      lastActivityAt: now,
    });
  });
});

describe("parseRefusals", () => {
  it("reads a JSONL log with Windows line endings", () => {
    const entries = [
      { kind: "read", target: "C:\\자료\\파일.txt" },
      { kind: "write", target: "/outside/new.txt" },
    ];
    expect(
      parseRefusals(`${entries.map((item) => JSON.stringify(item)).join("\r\n")}\r\n`),
    ).toEqual(entries);
  });

  it("reports no refusals for an empty log", () => {
    expect(parseRefusals("")).toEqual([]);
  });
});
