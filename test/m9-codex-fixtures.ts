// Codex 드라이버 테스트의 임시 홈, 가짜 app-server, 턴 입력.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, vi } from "vitest";
import {
  type CliProcess,
  type LaunchCli,
  type LaunchInput,
  launchCli,
} from "../src/engine/local/cli-process.js";
import { CodexDriver } from "../src/engine/local/codex/driver.js";
import type { ApprovalDecision, SteerTurn, TurnInput } from "../src/engine/local/driver.js";
import type { JobRecord } from "../src/engine/local/job-store.js";
import type { ApprovalRequest, Grants, Progress } from "../src/engine/types.js";

export const VERSION = "1.0.0";
const FAKE = fileURLToPath(new URL("./m9-codex-app-server.mjs", import.meta.url));

export const noGrants: Grants = { folders: [], domains: [] };

export interface LogEntry {
  in?: {
    id?: number | string;
    method?: string;
    params?: Record<string, unknown>;
    result?: unknown;
    error?: { code: number; message: string };
  };
  event?: "start" | "grandchild" | "stdin-end";
  pid?: number;
}

/** 프로세스가 살아 있는지. 거둬 가기 전의 좀비는 끝난 것으로 본다. */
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

export async function codexWorld() {
  const root = await realpath(
    await mkdtemp(join(process.env.VOCALOID_TEST_TMP ?? tmpdir(), "m9cx-")),
  );
  const home = join(root, "company");
  const cwd = join(root, "project");
  const exe = join(home, "clis", "codex", VERSION, "bin", "codex.exe");
  const workerHome = join(home, "worker-homes", "codex");
  const scenarioPath = join(root, "scenario.json");
  const logPath = join(root, "log.jsonl");
  await mkdir(join(exe, ".."), { recursive: true });
  await mkdir(workerHome, { recursive: true });
  await mkdir(cwd);
  await writeFile(exe, "");
  await writeFile(
    join(home, "clis", "codex", "current.json"),
    JSON.stringify({ version: VERSION }),
  );
  await writeFile(join(workerHome, "auth.json"), "{}");

  const launches: LaunchInput[] = [];
  const children: CliProcess[] = [];
  const launch: LaunchCli = (input) => {
    launches.push(input);
    const child = launchCli({
      exe: process.execPath,
      args: [FAKE],
      cwd: input.cwd,
      env: { ...input.env, FAKE_CODEX_SCENARIO: scenarioPath, FAKE_CODEX_LOG: logPath },
    });
    children.push(child);
    return child;
  };

  async function log(): Promise<LogEntry[]> {
    const text = await readFile(logPath, "utf8").catch(() => "");
    return text
      .split("\n")
      .filter((line) => line.endsWith("}"))
      .map((line) => JSON.parse(line) as LogEntry);
  }

  async function pids() {
    return (await log()).flatMap((entry) => (entry.pid === undefined ? [] : [entry.pid]));
  }

  onTestFinished(async () => {
    // 테스트가 실패해도 가짜 프로세스를 남기지 않는다.
    for (const pid of [...(await pids()), ...children.flatMap((child) => child.pid ?? [])]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  const job: JobRecord = {
    id: `vc-${randomUUID()}`,
    provider: "codex",
    model: "gpt-6.2-sol",
    thinking: "low",
    mode: "auto",
    cwd,
    systemPrompt: "역할 지시문",
    title: null,
    cliVersion: VERSION,
    createdAt: "2026-12-17T00:00:00.000Z",
    grants: noGrants,
  };

  return {
    root,
    home,
    cwd,
    exe,
    workerHome,
    job,
    launches,
    children,
    log,
    pids,
    driver: new CodexDriver(home, { launch }),
    scenario: (scenario: object) => writeFile(scenarioPath, JSON.stringify(scenario)),
    /** app-server가 받은 요청과 알림 */
    async received(method: string) {
      return (await log()).flatMap((entry) => (entry.in?.method === method ? [entry.in] : []));
    },
    /** 서버의 요청에 우리가 보낸 답 */
    async replies() {
      return (await log()).flatMap((entry) =>
        entry.in !== undefined && entry.in.method === undefined ? [entry.in] : [],
      );
    },
  };
}

export function turnHarness(job: JobRecord, overrides: Partial<TurnInput> = {}) {
  const controller = new AbortController();
  const seen = {
    progress: [] as Progress[],
    conversations: [] as string[],
    steerable: [] as (SteerTurn | null)[],
    approvals: [] as ApprovalRequest[],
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
    requestApproval: async (request): Promise<ApprovalDecision> => {
      seen.approvals.push(request);
      return { decision: "deny", reason: null };
    },
    onSteerable: (steer) => {
      seen.steerable.push(steer);
      if (steer) ready(steer);
    },
    ...overrides,
  };
  return { input, seen, controller, steerable };
}

export function message(
  text: string,
  phase: "commentary" | "final_answer" | null = "final_answer",
) {
  return {
    notify: "item/completed",
    params: { turnId: "turn-1", item: { type: "agentMessage", id: randomUUID(), text, phase } },
  };
}

export const done = { completed: { status: "completed" } };
