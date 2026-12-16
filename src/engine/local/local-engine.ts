// 자체 엔진. 작업 폴더를 만들고 실행기를 띄우고 파일로 상태를 읽는다. 일에 대한 기억이 없어 서버를 다시 켜도 이어진다.
import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { assertDirectory } from "../cwd.js";
import {
  type CancelOutcome,
  type Engine,
  EngineError,
  type JobResult,
  type JobStatus,
  type ModeCheck,
  type StartJobInput,
  type SteerDelivery,
} from "../types.js";
import type { WorkerDriver } from "./driver.js";
import {
  COMPANY_HOME_ENV,
  type JobRecord,
  type JobStateFile,
  type JobStore,
  newJobId,
} from "./job-store.js";
import { isLocked } from "./lock.js";
import { INTERRUPTED_MESSAGE, initialState } from "./runner.js";

const KEEP_FINISHED_MS = 30 * 24 * 60 * 60 * 1000;
const RESPAWN_AFTER_MS = 5000;
const MAX_SPAWNS = 3;

export interface LocalEngineOptions {
  store: JobStore;
  drivers: readonly WorkerDriver[];
  /** 테스트에서 프로세스를 띄우지 않으려고 바꿔 끼운다 */
  spawnRunner?: (jobId: string) => void;
  cancelTimeoutMs?: number;
}

export class LocalEngine implements Engine {
  private readonly store: JobStore;
  private readonly drivers: readonly WorkerDriver[];
  private readonly spawnRunner: (jobId: string) => void;
  private readonly cancelTimeoutMs: number;
  private readonly spawns = new Map<string, { count: number; at: number }>();

  constructor(options: LocalEngineOptions) {
    this.store = options.store;
    this.drivers = options.drivers;
    this.spawnRunner = options.spawnRunner ?? ((jobId) => spawnDetached(this.store.home, jobId));
    this.cancelTimeoutMs = options.cancelTimeoutMs ?? 10_000;
  }

  async start(input: StartJobInput): Promise<{ jobId: string }> {
    const driver = this.drivers.find((d) => d.provider === input.provider);
    if (!driver) throw new EngineError("invalid_input", unknownProvider(input.provider));
    await assertDirectory(input.cwd);
    const mode = driver.checkMode(input.mode);
    if (!mode.ok) throw new EngineError("invalid_input", mode.reason);
    // 링크나 짧은 이름으로 적은 경로도 실제 폴더로 바꿔야 폴더 안팎을 바르게 가른다.
    const cwd = await realpath(input.cwd);
    const unsafe = await driver.checkWorkspace(cwd);
    if (unsafe !== null) throw new EngineError("invalid_input", unsafe);
    const cli = await driver.check();
    if (!cli.ok) throw new EngineError("engine_unavailable", cli.reason);

    // 오래된 기록을 못 지워도 새 일은 시작한다.
    await this.removeOldJobs().catch(() => undefined);
    const job: JobRecord = {
      id: newJobId(),
      provider: input.provider,
      model: input.model ?? null,
      thinking: input.thinking ?? null,
      mode: mode.mode,
      cwd,
      systemPrompt: input.systemPrompt ?? null,
      title: input.title ?? null,
      cliVersion: cli.version,
      createdAt: new Date().toISOString(),
      grants: { folders: [], domains: [...input.network.domains] },
    };
    await this.store.create(job, input.prompt);
    await this.ensureRunner(job.id);
    return { jobId: job.id };
  }

  async checkMode(provider: string, mode?: string): Promise<ModeCheck> {
    const driver = this.drivers.find((d) => d.provider === provider);
    return driver ? driver.checkMode(mode) : { ok: false, reason: unknownProvider(provider) };
  }

  async steer(jobId: string, text: string): Promise<{ delivery: SteerDelivery }> {
    const { state } = await this.read(jobId);
    await this.store.addPrompt(jobId, text);
    this.spawns.delete(jobId);
    await this.ensureRunner(jobId);
    return { delivery: state.state === "running" ? "queued" : "applied" };
  }

  async cancel(jobId: string): Promise<CancelOutcome> {
    const before = await this.read(jobId);
    if (before.state.state !== "running") {
      return { state: before.state.state, droppedInstructions: 0 };
    }
    await this.store.addCancel(jobId);
    const deadline = Date.now() + this.cancelTimeoutMs;
    for (;;) {
      const { state } = await this.read(jobId);
      if (state.state !== "running" || Date.now() >= deadline) {
        return { state: state.state, droppedInstructions: state.droppedInstructions };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async status(jobId: string): Promise<JobStatus> {
    const { job, state } = await this.read(jobId);
    return {
      jobId,
      state: state.state,
      provider: job.provider,
      model: job.model,
      mode: job.mode,
      cwd: job.cwd,
      createdAt: job.createdAt,
      updatedAt: state.updatedAt,
      error: state.error,
      capabilities: { liveSteer: false, cancel: true },
      network: { domains: state.grants.domains },
      progress: state.progress,
      refusals: state.refusals,
      grants: state.grants,
    };
  }

  async result(jobId: string): Promise<JobResult> {
    const { state } = await this.read(jobId);
    const finished = state.state === "done" || state.state === "failed";
    return {
      jobId,
      state: state.state,
      text: finished ? state.text : null,
      error: state.error,
      network: { domains: state.grants.domains },
      refusals: state.refusals,
    };
  }

  async close(): Promise<void> {}

  /** 파일과 잠금으로 지금 상태를 판정한다. inbox를 state보다 먼저 읽어야 그 사이 가져간 지시를 놓치지 않는다. */
  private async read(jobId: string): Promise<{ job: JobRecord; state: JobStateFile }> {
    const job = await this.store.readJob(jobId);
    if (!job) {
      throw new EngineError(
        "job_not_found",
        `작업 "${jobId}"를 찾지 못했습니다(끝난 지 30일이 지난 작업은 지워집니다). assign이 돌려준 작업 ID를 그대로 넣었는지 확인하세요.`,
      );
    }
    const entries = await this.store.inbox(jobId);
    const state = (await this.store.readState(jobId)) ?? initialState(job);
    if (entries.some((e) => e.kind === "prompt" && !state.taken.includes(e.name))) {
      if (await this.ensureRunner(jobId)) {
        return { job, state: { ...state, state: "running", error: null } };
      }
      const error =
        "실행기가 시작되지 않습니다. PC의 저장소에서 npm run build를 실행한 뒤 steer로 이어서 시키세요.";
      return { job, state: { ...state, state: "failed", error } };
    }
    if (state.state === "running" && !(await isLocked(jobId))) {
      // 상태를 읽은 뒤 잠금을 보기 전에 끝났을 수 있으므로 한 번 더 읽는다.
      const again = (await this.store.readState(jobId)) ?? state;
      if (again.state !== "running") return { job, state: again };
      return { job, state: { ...again, state: "failed", error: INTERRUPTED_MESSAGE } };
    }
    return { job, state };
  }

  /** 잠금이 비어 있으면 실행기를 띄운다. 여러 번 띄워도 뜨지 않으면 false. */
  private async ensureRunner(jobId: string): Promise<boolean> {
    if (await isLocked(jobId)) {
      this.spawns.delete(jobId);
      return true;
    }
    const last = this.spawns.get(jobId);
    if (last && Date.now() - last.at < RESPAWN_AFTER_MS) return true;
    if (last && last.count >= MAX_SPAWNS) return false;
    this.spawns.set(jobId, { count: (last?.count ?? 0) + 1, at: Date.now() });
    this.spawnRunner(jobId);
    return true;
  }

  private async removeOldJobs(): Promise<void> {
    const limit = Date.now() - KEEP_FINISHED_MS;
    for (const jobId of await this.store.listJobIds()) {
      const state = await this.store.readState(jobId).catch(() => null);
      if (!state || state.state === "running" || !(Date.parse(state.updatedAt) < limit)) continue;
      if ((await this.store.inbox(jobId)).length > 0 || (await isLocked(jobId))) continue;
      await this.store.remove(jobId);
    }
  }
}

function unknownProvider(provider: string): string {
  return `공급자 "${provider}"가 없습니다. 공급자 이름을 확인하세요.`;
}

/** 서버가 꺼져도 남도록 떼어서 띄운다. 이 PC에서는 부모의 Job Object에서도 빠진다(2026-12-16 실측). */
function spawnDetached(home: string, jobId: string): void {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./runner-main.js", import.meta.url)), jobId],
    {
      cwd: home,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, [COMPANY_HOME_ENV]: home },
    },
  );
  child.on("error", () => undefined);
  child.unref();
}
