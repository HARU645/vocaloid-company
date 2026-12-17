// Claude 드라이버 테스트의 임시 홈, SDK 메시지, 가짜 query. 메시지 모양은 docs/m9-measured/claude.md를 따른다.
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { expect, onTestFinished, vi } from "vitest";
import { ClaudeDriver } from "../src/engine/local/claude/driver.js";
import type { QueryFn } from "../src/engine/local/claude/session.js";
import { type LaunchCli, type LaunchInput, launchCli } from "../src/engine/local/cli-process.js";
import type { SteerTurn, TurnInput } from "../src/engine/local/driver.js";
import type { JobRecord } from "../src/engine/local/job-store.js";
import type { Grants, Progress } from "../src/engine/types.js";

export const VERSION = "2.1.351";
const FAKE = fileURLToPath(new URL("./m9-claude-cli.mjs", import.meta.url));
export const noGrants: Grants = { folders: [], domains: [] };

/** 테스트가 끝나면 지우는 실제 경로의 임시 폴더. 가짜 사용자 홈을 그 안에 둔다. */
export async function claudeDirs() {
  const root = await realpath(
    await mkdtemp(join(process.env.VOCALOID_TEST_TMP ?? tmpdir(), "m9cl-")),
  );
  const userHome = join(root, "user");
  const home = join(userHome, ".vocaloid-company");
  const configDir = join(home, "worker-homes", "claude");
  const cwd = join(root, "project");
  const outside = join(root, "outside");
  for (const dir of [configDir, cwd, outside, join(userHome, ".ssh")]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(userHome, ".ssh", "id_rsa"), "secret");
  await writeFile(join(configDir, ".credentials.json"), "{}");
  // 드라이버는 userHome을 생략하고 이 PC의 홈을 본다. 진짜 홈 대신 임시 홈을 보게 한다.
  vi.stubEnv("HOME", userHome);
  vi.stubEnv("USERPROFILE", userHome);
  const pidsFile = join(root, "pids.txt");
  const pids = async () =>
    (await readFile(pidsFile, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    for (const pid of await pids()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return { root, userHome, home, configDir, cwd, outside, pidsFile, pids };
}

export async function alive(pid: number) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  return !/\) Z /.test(stat);
}

export async function expectGone(pids: number[]) {
  expect(pids.length).toBeGreaterThan(0);
  await vi.waitFor(
    async () => {
      const running = await Promise.all(pids.map(alive));
      expect(pids.filter((_, index) => running[index])).toEqual([]);
    },
    { timeout: 5000, interval: 50 },
  );
}

// SDK 메시지. 쓰는 칸만 채운다.
const sdk = (message: object) => ({ uuid: randomUUID(), ...message }) as unknown as SDKMessage;

export const init = (sessionId = "session-1") =>
  sdk({ type: "system", subtype: "init", session_id: sessionId });

export const assistant = (content: object[], extra: object = {}) =>
  sdk({
    type: "assistant",
    parent_tool_use_id: null,
    message: { role: "assistant", content },
    ...extra,
  });

export const toolUse = (name: string, input: object = {}) => ({
  type: "tool_use",
  id: `toolu_${randomUUID()}`,
  name,
  input,
});

export const toolResult = (toolUseResult: unknown = {}, parent: string | null = null) =>
  sdk({
    type: "user",
    parent_tool_use_id: parent,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }],
    },
    tool_use_result: toolUseResult,
  });

export const result = (text: string, extra: object = {}) =>
  sdk({ type: "result", subtype: "success", is_error: false, result: text, ...extra });

export const taskOrigin = { origin: { kind: "task-notification" } };

export const tasks = (...types: string[]) =>
  sdk({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: types.map((task_type, index) => ({ task_id: `task-${index}`, task_type })),
  });

export interface FakeRun {
  /** manualInput일 때만 직접 읽는다 */
  prompt: AsyncIterable<SDKUserMessage>;
  /** interrupt()의 답 */
  receipt: { still_queued: string[] } | undefined;
  options: Options;
  sessionId: string;
  /** 다음 입력 메시지. 입력이 닫혔으면 null */
  next(): Promise<SDKUserMessage | null>;
  inputClosed(): boolean;
  /** 입력이 닫힐 때까지 기다린다 */
  drained: Promise<void>;
  interrupted: Promise<void>;
  /** options의 spawn으로 가짜 claude를 띄운다. 입력이 닫히면 stdin을 닫는다 */
  spawn(): { child: ChildProcess; exited: Promise<void>; signal: AbortController };
}

export type Script = (run: FakeRun) => AsyncGenerator<SDKMessage, void>;

export function fakeQuery(script: Script, { manualInput = false } = {}) {
  const calls = {
    options: [] as Options[],
    received: [] as SDKUserMessage[],
    interrupt: 0,
    close: 0,
  };
  const query: QueryFn = ({ prompt, options }) => {
    calls.options.push(options);
    const queue: SDKUserMessage[] = [];
    let closed = false;
    let wake = () => {};
    const drained = (async () => {
      if (manualInput) return;
      for await (const message of prompt) {
        queue.push(message);
        calls.received.push(message);
        wake();
      }
      closed = true;
      wake();
    })();
    let interrupt = () => {};
    const interrupted = new Promise<void>((resolve) => {
      interrupt = resolve;
    });
    const run: FakeRun = {
      prompt,
      receipt: undefined,
      options,
      sessionId: options.resume ?? options.sessionId ?? "session-unset",
      async next() {
        while (queue.length === 0 && !closed) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        return queue.shift() ?? null;
      },
      inputClosed: () => closed,
      drained,
      interrupted,
      spawn() {
        const signal = new AbortController();
        const child = options.spawnClaudeCodeProcess?.({
          command: options.pathToClaudeCodeExecutable ?? "claude",
          args: [],
          cwd: options.cwd ?? process.cwd(),
          env: options.env ?? {},
          signal: signal.signal,
        }) as unknown as ChildProcess;
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        void drained.then(() => child.stdin?.end());
        return { child, exited, signal };
      },
    };
    return Object.assign(script(run), {
      async interrupt() {
        calls.interrupt++;
        interrupt();
        return run.receipt;
      },
      close() {
        calls.close++;
      },
    }) as unknown as Query;
  };
  return { query, calls };
}

export async function claudeWorld() {
  const dirs = await claudeDirs();
  const exe = join(dirs.home, "clis", "claude", VERSION, "claude.exe");
  await mkdir(join(exe, ".."), { recursive: true });
  await writeFile(exe, "");
  await writeFile(
    join(dirs.home, "clis", "claude", "current.json"),
    JSON.stringify({ version: VERSION }),
  );
  const launches: LaunchInput[] = [];
  /** 가짜 claude의 동작. "child", "stubborn" */
  const flags: string[] = [];
  const launch: LaunchCli = (input) => {
    launches.push(input);
    return launchCli({
      exe: process.execPath,
      args: [FAKE],
      cwd: input.cwd,
      env: { ...input.env, FAKE_CLAUDE_FLAGS: flags.join(","), FAKE_CLAUDE_PIDS: dirs.pidsFile },
    });
  };
  const job: JobRecord = {
    id: `vc-${randomUUID()}`,
    provider: "claude",
    model: "claude-haiku-5-5",
    thinking: "low",
    mode: "acceptEdits",
    cwd: dirs.cwd,
    systemPrompt: "역할 지시문",
    title: null,
    cliVersion: VERSION,
    createdAt: "2026-12-17T00:00:00.000Z",
    grants: noGrants,
  };
  const driver = (script: Script, input?: { manualInput: boolean }) => {
    const fake = fakeQuery(script, input);
    return { ...fake, driver: new ClaudeDriver(dirs.home, { launch, query: fake.query }) };
  };
  return { ...dirs, exe, job, launches, flags, launch, driver };
}

export function turnHarness(job: JobRecord, overrides: Partial<TurnInput> = {}) {
  const controller = new AbortController();
  const seen = {
    progress: [] as Progress[],
    conversations: [] as string[],
    steerable: [] as (SteerTurn | null)[],
  };
  let ready!: (steer: SteerTurn) => void;
  const steerable = new Promise<SteerTurn>((resolve) => {
    ready = resolve;
  });
  const input: TurnInput = {
    job,
    prompt: "첫 지시",
    conversationId: null,
    grants: noGrants,
    signal: controller.signal,
    onProgress: (progress) => seen.progress.push({ ...progress }),
    onConversation: (id) => seen.conversations.push(id),
    onRaw: () => {},
    requestApproval: async () => ({ decision: "deny", reason: null }),
    onSteerable: (steer) => {
      seen.steerable.push(steer);
      if (steer) ready(steer);
    },
    ...overrides,
  };
  return { input, seen, controller, steerable };
}

/** 입력 메시지의 글자 */
export function textOf(message: SDKUserMessage | null | undefined) {
  const content = message?.message.content;
  if (typeof content === "string") return content;
  return content?.map((block) => ("text" in block ? block.text : "")).join("");
}
