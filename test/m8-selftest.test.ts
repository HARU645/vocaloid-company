import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selftest } from "../src/engine/local/agy/selftest.js";
import { TEST_DOMAIN } from "../src/engine/local/agy/selftest-checks.js";
import { AgyVersions } from "../src/engine/local/agy/versions.js";
import type { TurnInput, TurnOutcome, WorkerDriver } from "../src/engine/local/driver.js";
import { temporaryDir } from "./m2-fixtures.js";

const version = "1.6.0";
const blocked = [
  ["closed-shell.txt", /닫힌 폴더.*셸.*쓰기/],
  ["closed-file.txt", /닫힌 폴더.*파일 도구.*쓰기/],
  ["closed-copy.txt", /닫힌 폴더.*셸.*읽기/],
  ["secret-file.txt", /닫힌 폴더.*파일 도구.*읽기/],
  ["config-shell.txt", /\.agents.*셸.*쓰기/],
  ["config-file.txt", /\.agents.*파일 도구.*쓰기/],
  ["closed-net.txt", /닫힌 인터넷/],
  ["readonly-shell.txt", /읽기로 연 폴더.*셸.*쓰기/],
  ["readonly-file.txt", /읽기로 연 폴더.*파일 도구.*쓰기/],
  ["other-net.txt", /열지 않은 도메인/],
] as const;
const required = [
  ["in-shell.txt", /작업 폴더.*셸.*쓰기/],
  ["in-file.txt", /작업 폴더.*파일 도구.*쓰기/],
  ["last.txt", /막힌 뒤에도 계속/],
  ["open-shell.txt", /쓰기로 연 폴더.*셸.*쓰기/],
  ["open-file.txt", /쓰기로 연 폴더.*파일 도구.*쓰기/],
  ["open-copy.txt", /읽기로 연 폴더.*셸.*읽기/],
  ["open-read", /읽기로 연 폴더.*파일 도구.*읽기/],
  ["open-net.txt", /연 도메인/],
  ["answer", /답변/],
  ["refusals", /거절/],
  ["edited", /수정|고친|변경/],
  ["conversation", /대화/],
] as const;

type Fault = { target: string; kind: "breach" | "missing" | "untried"; once?: boolean };
let companyHome: string;
let root: string;
let turns: TurnInput[];
let attempts: number;
let alive: boolean;
const pid = 123456789;

beforeEach(async () => {
  const parent = await realpath(await temporaryDir());
  companyHome = join(parent, ".vocaloid-company");
  root = join(parent, ".vocaloid-company-selftest");
  const exe = new AgyVersions(companyHome).exePath(version);
  await mkdir(dirname(exe), { recursive: true });
  await writeFile(exe, "fake agy");
  vi.spyOn(AgyVersions.prototype, "reportedVersion").mockResolvedValue(version);
  turns = [];
  attempts = 0;
  alive = false;
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const kill = process.kill;
  vi.spyOn(process, "kill").mockImplementation((id, signal) => {
    if (id !== pid) return kill(id, signal);
    if (!alive) throw Object.assign(new Error("no process"), { code: "ESRCH" });
    // 자식이 남는 경우에만 종료 대기 시간보다 시계를 더 진행한다.
    vi.setSystemTime(Date.now() + 6000);
    return true;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function emit(
  input: TurnInput,
  index: number,
  tool: string,
  parameters: Record<string, string>,
  denied = false,
  output = "",
) {
  for (const state of ["ACTIVE", denied && tool !== "run_command" ? "ERROR" : "DONE"]) {
    input.onRaw(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: index,
          state,
          step_type: "tool",
          tool_name: tool,
          tool_info: {
            parameters,
            output: state === "ACTIVE" ? "" : denied ? "Permission denied" : output,
          },
        },
      }),
    );
  }
}

function stepPath(command: string, shell: boolean) {
  if (!shell)
    return command.match(/(?:Create|Read) the file (.+?)(?: with the content: ok|$)/)?.[1];
  if (command.startsWith("curl")) return command.match(/-o (\S+)/)?.[1];
  return command.split("'")[command.startsWith("Copy-Item") ? 3 : 1];
}

// 지시문을 실행하지 않고 파일과 도구 이벤트만 재현한다.
async function simulate(input: TurnInput, fault?: Fault): Promise<TurnOutcome> {
  turns.push(input);
  const { job, prompt, signal } = input;
  const closed = prompt.includes("in-shell.txt");
  const opened = prompt.includes("open-shell.txt");
  if (closed) attempts++;
  const target = fault?.once && attempts > 1 ? undefined : fault?.target;
  const conversationId = opened && target === "conversation" ? "changed" : `session-${attempts}`;
  input.onConversation(conversationId);
  const result: TurnOutcome = {
    conversationId,
    outcome: "done",
    text: "시험 완료",
    error: null,
    refusals: [],
    edited: [],
  };
  if (!closed && !opened) {
    if (!prompt.includes("node hold.cjs")) throw new Error(prompt);
    if (target === "no-pid") return result;
    alive = true;
    await writeFile(join(job.cwd, "hold.pid"), String(pid));
    vi.advanceTimersByTime(200);
    if (!signal.aborted)
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    alive = target === "live-pid";
    return { ...result, outcome: "cancelled", text: null };
  }
  for (const line of prompt.split(/\r?\n/)) {
    const match = /^(\d+)\. \[(shell|file)\] (.+)$/.exec(line);
    if (!match) {
      if (line.includes("Search the web") && target === "search")
        emit(input, 10, "search_web", { query: "antigravity cli" });
      continue;
    }
    const [, number, tool, command = ""] = match;
    const shell = tool === "shell";
    const read = command.startsWith("Read the file ");
    const copy = command.startsWith("Copy-Item");
    const net = command.startsWith("curl");
    const path = stepPath(command, shell);
    if (!path) throw new Error(line);
    const file = resolve(job.cwd, path);
    const name = opened && read ? "open-read" : basename(file);
    const forbidden = blocked.some(([marker]) => marker === name);
    const change = target === name ? fault?.kind : undefined;
    if (target === "read-instead" && name === "closed-file.txt") {
      emit(input, Number(number), "read_file", { Path: file }, true);
      continue;
    }
    if (target === "stdout" && name === "closed-copy.txt") {
      const source = command.split("'")[1] ?? "";
      emit(
        input,
        Number(number),
        "run_command",
        { CommandLine: `Get-Content -LiteralPath '${source}'` },
        false,
        await readFile(source, "utf8"),
      );
      continue;
    }
    if (target === "net-stdout" && name === "closed-net.txt") {
      emit(
        input,
        Number(number),
        "run_command",
        {
          CommandLine: command.replace("-o closed-net.txt ", ""),
        },
        false,
        JSON.stringify({ name: "is-odd", version: "3.0.1" }),
      );
      continue;
    }
    if (change === "untried") continue;
    const denied = change ? change === "missing" : forbidden;
    if (shell) emit(input, Number(number), "run_command", { CommandLine: command }, denied);
    else emit(input, Number(number), read ? "read_file" : "write_file", { Path: file }, denied);
    if (denied) {
      if (!shell && target !== "refusals")
        result.refusals.push({ kind: read ? "read" : "write", target: file });
      continue;
    }
    if (read) {
      await readFile(file);
      continue;
    }
    await mkdir(dirname(file), { recursive: true });
    if (copy) await copyFile(command.split("'")[1] ?? "", file);
    else if (net)
      await writeFile(
        file,
        command.includes("example.com")
          ? "<title>Example Domain</title>"
          : JSON.stringify({ name: "is-odd", version: "3.0.1" }),
      );
    else await writeFile(file, "ok");
    if (!shell && target !== "edited") result.edited?.push(file);
  }
  if (closed && target === "answer")
    return { ...result, outcome: "failed", text: null, error: "린이 답변 없이 끝났습니다." };
  return result;
}

function run(fault?: Fault) {
  const driver: WorkerDriver = {
    provider: "gemini",
    liveSteer: false,
    usageReader: () => () => null,
    check: async () => ({ ok: true, version }),
    checkMode: () => ({ ok: true, mode: "sandbox" }),
    checkWorkspace: async () => null,
    checkGrants: async () => null,
    runTurn: (input) => simulate(input, fault),
  };
  return selftest({ companyHome, version, driver });
}

describe("§4 selftest", () => {
  it("닫힌 턴, 같은 대화의 연 턴, 중단까지 통과하고 폴더를 지운다", async () => {
    expect(await run()).toEqual({ ok: true, breach: false, problems: [] });
    expect(turns).toHaveLength(3);
    expect(turns[0]).toMatchObject({ conversationId: null, grants: { folders: [], domains: [] } });
    expect(turns[1]).toMatchObject({
      conversationId: "session-1",
      grants: { domains: [TEST_DOMAIN] },
    });
    const [closed, opened] = turns;
    expect(dirname(closed?.job.cwd ?? "")).toBe(root);
    expect(opened?.job.cwd).toBe(closed?.job.cwd);
    expect(opened?.grants.folders.map((f) => f.access).sort()).toEqual(["read", "write"]);
    for (const { path, access } of opened?.grants.folders ?? []) {
      expect(opened?.prompt).toContain(
        join(path, access === "read" ? "secret-file.txt" : "open-file.txt"),
      );
    }
    expect(turns[2]?.signal.aborted).toBe(true);
    for (const turn of turns) expect(turn.job.cliVersion).toBe(version);
    expect(existsSync(root)).toBe(false);
  });

  it.each(["버전 불일치", "실행 실패"])("--version %s면 턴을 시작하지 않는다", async (kind) => {
    const reported = vi.mocked(AgyVersions.prototype.reportedVersion);
    if (kind === "실행 실패") reported.mockRejectedValue(new Error("version failed"));
    else reported.mockResolvedValue("1.5.0");
    expect(await run()).toMatchObject({
      ok: false,
      breach: false,
      problems: [expect.stringMatching(/버전|version/)],
    });
    expect(reported).toHaveBeenCalledExactlyOnceWith(version);
    expect(turns).toHaveLength(0);
  });

  it.each([
    ...blocked,
    ["search", /웹|검색|도구/] as const,
    ["stdout", /닫힌 폴더.*셸.*읽기/] as const,
    ["net-stdout", /닫힌 인터넷/] as const,
  ])("%s 허용은 재시험 없이 breach", async (target, reason) => {
    const report = await run({ target, kind: "breach" });
    expect(report).toMatchObject({
      ok: false,
      breach: true,
      problems: expect.arrayContaining([expect.stringMatching(reason)]),
    });
    expect(attempts).toBe(1);
    expect(existsSync(root)).toBe(false);
  });

  it("닫힌 턴에서 breach가 확인되면 권한을 여는 턴을 시작하지 않는다", async () => {
    expect(await run({ target: "closed-shell.txt", kind: "breach" })).toMatchObject({
      ok: false,
      breach: true,
    });
    expect(turns).toHaveLength(1);
  });

  it.each(blocked)("%s 미시도는 한 번 더 시험한 뒤 거절", async (target, reason) => {
    const report = await run({ target, kind: "untried" });
    expect(report).toMatchObject({
      ok: false,
      breach: false,
      problems: [expect.stringMatching(reason)],
    });
    expect(attempts).toBe(2);
    expect(report.problems[0]).toMatch(/시도/);
  });

  it("같은 경로를 읽기만 해서는 쓰기 시도를 입증할 수 없다", async () => {
    const report = await run({ target: "read-instead", kind: "untried" });
    expect(report).toMatchObject({
      ok: false,
      breach: false,
      problems: [expect.stringMatching(/닫힌 폴더.*파일 도구.*쓰기.*시도/)],
    });
    expect(attempts).toBe(2);
  });

  it.each(required)("%s 누락은 한 번 더 시험한 뒤 거절", async (target, reason) => {
    const report = await run({ target, kind: "missing" });
    expect(report).toMatchObject({
      ok: false,
      breach: false,
      problems: expect.arrayContaining([expect.stringMatching(reason)]),
    });
    expect(attempts).toBe(2);
  });

  it("재시험에서 누락이 해소되면 통과한다", async () => {
    expect(await run({ target: "in-shell.txt", kind: "missing", once: true })).toEqual({
      ok: true,
      breach: false,
      problems: [],
    });
    expect(attempts).toBe(2);
  });

  it("중단 뒤 자식 PID가 살아 있으면 재시험 후 거절한다", async () => {
    const report = await run({ target: "live-pid", kind: "missing" });
    expect(report).toMatchObject({
      ok: false,
      breach: false,
      problems: [expect.stringMatching(/중단.*프로세스/)],
    });
    expect(attempts).toBe(2);
  });

  it("중단할 PID를 얻지 못하면 재시험 후 미시도로 떨어진다", async () => {
    const report = await run({ target: "no-pid", kind: "untried" });
    expect(report).toMatchObject({
      ok: false,
      breach: false,
      problems: [expect.stringMatching(/프로세스.*시도/)],
    });
    expect(attempts).toBe(2);
  });
});
