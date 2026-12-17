// M9 테스트가 함께 쓰는 가짜 드라이버와 임시 작업 세계. 진짜 CLI와 로그인은 쓰지 않는다.
import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";
import type { TurnInput, TurnOutcome, WorkerDriver } from "../src/engine/local/driver.js";
import { type JobRecord, JobStore } from "../src/engine/local/job-store.js";
import { LocalEngine } from "../src/engine/local/local-engine.js";
import { type RunnerOptions, runJob } from "../src/engine/local/runner.js";
import type { ApprovalRequest, PendingApproval } from "../src/engine/types.js";
import { temporaryDir } from "./m2-fixtures.js";

export const done: TurnOutcome = {
  outcome: "done",
  conversationId: "conversation-1",
  text: "작업 완료",
  error: null,
  refusals: [],
};

export const cancelled: TurnOutcome = { ...done, outcome: "cancelled", text: null };

export const commandRequest: ApprovalRequest = {
  kind: "command",
  command: "npm install left-pad",
  cwd: "D:\\proj",
  files: [],
  host: null,
  reason: "패키지 설치",
};

export function fileRequest(...paths: string[]): ApprovalRequest {
  return {
    kind: "file_change",
    command: null,
    cwd: null,
    files: paths.map((path) => ({ path, change: "update" as const })),
    host: null,
    reason: null,
  };
}

export function pendingApproval(
  request: ApprovalRequest = commandRequest,
  id = "req-1a2b3c4d",
): PendingApproval {
  return {
    ...request,
    id,
    requestedAt: "2026-12-17T01:00:00.000Z",
    expiresAt: "2026-12-17T02:00:00.000Z",
  };
}

export function gate<T = void>() {
  let open!: (value: T) => void;
  const ready = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { open, ready };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 감시자가 여러 번 돌 시간. "일어나지 않았다"를 확인할 때만 쓴다. 느려도 거짓 실패는 없다. */
export const severalPolls = () => sleep(120);

export function fakeDriver(liveSteer = false) {
  return {
    provider: "gemini",
    liveSteer,
    usageReader: () => () => null,
    check: async () => ({ ok: true as const, version: "1.5.0" }),
    checkMode: () => ({ ok: true as const, mode: "sandbox" }),
    checkWorkspace: async () => null,
    checkGrants: async () => null,
    runTurn: vi.fn<WorkerDriver["runTurn"]>().mockResolvedValue(done),
  };
}

const cleanups: (() => Promise<void>)[] = [];

/** afterEach에서 부른다. 남은 실행기를 중단시키고 끝날 때까지 기다린다. */
export async function closeWorlds() {
  for (const cleanup of cleanups.splice(0)) await cleanup();
}

export async function world(options: { liveSteer?: boolean; runner?: RunnerOptions } = {}) {
  const root = await realpath(await temporaryDir());
  const cwd = join(root, "project");
  await mkdir(cwd);
  const store = new JobStore(join(root, "company"));
  const driver = fakeDriver(options.liveSteer);
  const runners: Promise<void>[] = [];
  const ids: string[] = [];
  const release = gate();
  const run = (id: string) =>
    runJob(store, id, [driver], { pollMs: 10, ...(options.runner ?? {}) });
  const spawnRunner = (id: string) => {
    runners.push(run(id));
  };
  /** 같은 작업 폴더를 보는 또 다른 서버. 서버를 다시 켠 것과 같다 */
  const server = (spawn: (id: string) => void = spawnRunner) =>
    new LocalEngine({
      store: new JobStore(store.home),
      drivers: [driver],
      spawnRunner: spawn,
      cancelTimeoutMs: 3000,
    });
  const engine = server();
  cleanups.push(async () => {
    release.open();
    for (const id of ids) await store.addCancel(id).catch(() => undefined);
    await Promise.all(runners);
  });

  async function start(prompt = "첫 지시") {
    const { jobId } = await engine.start({
      provider: "gemini",
      cwd,
      prompt,
      network: { domains: [] },
    });
    ids.push(jobId);
    return jobId;
  }

  /** 실행기 없이 작업 폴더만 만든다. 상태를 직접 꾸밀 때 쓴다 */
  async function seed(prompt = "첫 지시") {
    const job: JobRecord = {
      id: `vc-${randomUUID()}`,
      provider: "gemini",
      cwd,
      grants: { folders: [], domains: [] },
      model: null,
      thinking: null,
      mode: "sandbox",
      systemPrompt: null,
      title: null,
      cliVersion: "1.5.0",
      createdAt: new Date().toISOString(),
    };
    await store.create(job, prompt);
    ids.push(job.id);
    const [first] = await store.inbox(job.id);
    return { job, id: job.id, first: first?.name ?? "" };
  }

  const turns = (): TurnInput[] => driver.runTurn.mock.calls.map(([turn]) => turn);
  const finished = () => Promise.all(runners);

  return {
    root,
    cwd,
    store,
    driver,
    engine,
    server,
    runners,
    release,
    run,
    start,
    seed,
    turns,
    finished,
  };
}

export type World = Awaited<ReturnType<typeof world>>;

/** 승인 요청이 count개 보일 때까지 기다린다. */
export async function pending(engine: LocalEngine, jobId: string, count = 1) {
  return vi.waitFor(
    async () => {
      const status = await engine.status(jobId);
      expect(status.state).toBe("needs_permission");
      expect(status.approvals).toHaveLength(count);
      return status.approvals;
    },
    { timeout: 4000, interval: 10 },
  );
}
