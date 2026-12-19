// 자체 엔진. 작업 폴더를 만들고 실행기를 띄우고 파일로 상태를 읽는다. 일에 대한 기억이 없어 서버를 다시 켜도 이어진다.
import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { assertDirectory } from "../cwd.js";
import { mergeGrants } from "../grants.js";
import {
  type AnswerOutcome,
  type ApprovalAnswer,
  type CancelOutcome,
  type Engine,
  EngineError,
  type Grants,
  type JobFacts,
  type JobResult,
  type JobStatus,
  type ModeCheck,
  type StartJobInput,
  type SteerDelivery,
  type UsageQuery,
  type UsageReport,
} from "../types.js";
import { archiveJob, factsOf, readArchive } from "./archive.js";
import type { WorkerDriver } from "./driver.js";
import { typicalMs } from "./durations.js";
import { elapsedMs, judgeHealth } from "./health.js";
import {
  COMPANY_HOME_ENV,
  isMissing,
  type JobRecord,
  type JobStateFile,
  type JobStore,
  newJobId,
} from "./job-store.js";
import { acquireLock, isLocked } from "./lock.js";
import { INTERRUPTED_MESSAGE, initialState } from "./runner.js";
import { collectUsage } from "./usage.js";

const KEEP_FINISHED_MS = 30 * 24 * 60 * 60 * 1000;
const RESPAWN_AFTER_MS = 5000;
const MAX_SPAWNS = 3;
/** 이만큼 지나면 다시 시도한다. 그 사이 PC에서 빌드를 고쳤을 수 있다. */
const SPAWN_RESET_MS = 60_000;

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

  usage(query: UsageQuery): Promise<UsageReport> {
    return collectUsage(this.store, this.drivers, query);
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
    const grants = { folders: [], domains: [...input.network.domains] };
    const refusal = await driver.checkGrants(grants);
    if (refusal !== null) throw new EngineError("invalid_input", refusal);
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
      role: input.role ?? null,
      batch: input.batch ?? null,
      cliVersion: cli.version,
      createdAt: new Date().toISOString(),
      grants,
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
    const { job, state } = await this.read(jobId);
    const name = await this.send(jobId, text);
    if (state.state !== "running") return { delivery: "applied" };
    if (this.drivers.find((d) => d.provider === job.provider)?.liveSteer) {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        await pause(deadline);
        const latest = await this.store.readState(jobId).catch(() => null);
        if (!latest) break;
        if (latest.delivered?.includes(name)) return { delivery: "applied" };
      }
    }
    return { delivery: "queued" };
  }

  async grant(jobId: string, grants: Grants, text: string): Promise<Grants> {
    const { job, state } = await this.read(jobId);
    if (visible(state).state === "needs_permission") {
      throw new EngineError(
        "invalid_input",
        `작업 "${jobId}"가 승인을 기다리고 있습니다. approve에 request_id와 decision을 넣어 먼저 답하세요.`,
      );
    }
    if (state.state === "running") {
      throw new EngineError(
        "invalid_input",
        `작업 "${jobId}"가 아직 돌고 있어 권한을 바꿀 수 없습니다. wait로 끝난 것을 확인한 뒤 다시 부르세요.`,
      );
    }
    const driver = this.drivers.find((d) => d.provider === job.provider);
    if (!driver) throw new EngineError("invalid_input", unknownProvider(job.provider));
    const folders = await Promise.all(
      grants.folders.map(async ({ path, access }) => {
        await assertDirectory(path);
        return { path: await realpath(path), access };
      }),
    );
    const merged = mergeGrants(state.grants, { folders, domains: grants.domains });
    const unsafe = await driver.checkGrants(merged);
    if (unsafe !== null) throw new EngineError("invalid_input", unsafe);
    await this.send(jobId, text, merged);
    return merged;
  }

  async answer(jobId: string, answer: ApprovalAnswer): Promise<AnswerOutcome> {
    const waiting = (view: Pick<AnswerOutcome, "approvals">) =>
      view.approvals.some((item) => item.id === answer.requestId);
    if (!waiting(visible((await this.read(jobId)).state))) {
      throw new EngineError(
        "invalid_input",
        `승인 요청 "${answer.requestId}"은 이미 끝났거나 시한이 지났을 수 있습니다. status로 기다리는 요청을 확인하세요.`,
      );
    }
    const name = await this.store.addAnswer(jobId, answer).catch((error: unknown) => {
      throw isMissing(error) ? notFound(jobId) : unreadable(jobId, error);
    });
    const deadline = Date.now() + 5000;
    for (;;) {
      const { state } = await this.read(jobId);
      const view = visible(state);
      if (!waiting(view) || Date.now() >= deadline) {
        const record = state.decisions?.find((item) => item.id === answer.requestId);
        return { ...view, applied: record?.by === name, decision: record?.decision ?? null };
      }
      await pause(deadline);
    }
  }

  async cancel(jobId: string): Promise<CancelOutcome> {
    const { state: before } = await this.read(jobId);
    if (before.state !== "running") {
      return { state: before.state, error: before.error, droppedInstructions: 0 };
    }
    await this.store.addCancel(jobId);
    const deadline = Date.now() + this.cancelTimeoutMs;
    for (;;) {
      const { state } = await this.read(jobId);
      if (state.state !== "running" || Date.now() >= deadline) {
        const { error, droppedInstructions } = state;
        return { state: visible(state).state, error, droppedInstructions };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async status(jobId: string): Promise<JobStatus> {
    const { job, state } = await this.read(jobId);
    const driver = this.drivers.find((d) => d.provider === job.provider);
    const now = Date.now();
    const role = job.role ?? null;
    return {
      jobId,
      ...visible(state),
      provider: job.provider,
      role,
      title: job.title,
      model: job.model,
      cliVersion: job.cliVersion ?? null,
      mode: job.mode,
      cwd: job.cwd,
      createdAt: job.createdAt,
      updatedAt: state.updatedAt,
      error: state.error,
      capabilities: {
        liveSteer: this.drivers.find((d) => d.provider === job.provider)?.liveSteer ?? false,
        cancel: true,
      },
      network: { domains: state.grants.domains },
      progress: state.progress,
      refusals: state.refusals,
      grants: state.grants,
      edited: state.edited ?? [],
      turnStartedAt: state.turnStartedAt ?? null,
      heartbeatAt: state.heartbeatAt ?? null,
      stalledAt: state.stalledAt ?? null,
      health: judgeHealth(state, driver?.stallAfterMs, now),
      elapsedMs: elapsedMs(state, now),
      typicalMs: await typicalMs(this.store.home, { provider: job.provider, role }),
    };
  }

  async recent(since: Date): Promise<JobStatus[]> {
    const list: JobStatus[] = [];
    for (const jobId of await this.store.listJobIds()) {
      // 한 일의 기록이 깨져도 나머지는 보여 준다.
      const state = await this.store.readState(jobId).catch(() => null);
      if (state && state.state !== "running" && !(Date.parse(state.updatedAt) >= since.getTime()))
        continue;
      const status = await this.status(jobId).catch(() => null);
      if (status) list.push(status);
    }
    return list;
  }

  archived(): Promise<JobFacts[]> {
    return readArchive(this.store.home);
  }

  async result(jobId: string): Promise<JobResult> {
    const { state } = await this.read(jobId);
    if (state.state !== "running") {
      // 못 남기면 알림이 한 번 더 갈 뿐이다.
      await this.store.markCollected(jobId, state.updatedAt).catch(() => undefined);
    }
    return {
      jobId,
      state: visible(state).state,
      text: state.state === "running" ? null : state.text,
      error: state.error,
      network: { domains: state.grants.domains },
      refusals: state.refusals,
    };
  }

  private async send(jobId: string, text: string, grants?: Grants): Promise<string> {
    const name = await this.store.addPrompt(jobId, text, grants).catch((error: unknown) => {
      throw isMissing(error) ? notFound(jobId) : unreadable(jobId, error);
    });
    this.spawns.delete(jobId);
    await this.ensureRunner(jobId);
    return name;
  }

  /** 파일과 잠금으로 지금 상태를 판정한다. inbox를 state보다 먼저 읽어야 그 사이 가져간 지시를 놓치지 않는다. */
  private async read(jobId: string): Promise<{ job: JobRecord; state: JobStateFile }> {
    try {
      return await this.readFiles(jobId);
    } catch (error) {
      throw error instanceof EngineError ? error : unreadable(jobId, error);
    }
  }

  private async readFiles(jobId: string): Promise<{ job: JobRecord; state: JobStateFile }> {
    const job = await this.store.readJob(jobId);
    if (!job) throw notFound(jobId);
    const entries = await this.store.inbox(jobId);
    const state = (await this.store.readState(jobId)) ?? initialState(job);
    if (entries.some((e) => e.kind === "prompt" && !state.taken.includes(e.name))) {
      if (state.state === "running" && (await isLocked(jobId))) return { job, state };
      if (await this.ensureRunner(jobId)) {
        return { job, state: { ...state, state: "running", approvals: [], error: null } };
      }
      const error =
        "실행기가 시작되지 않습니다. PC의 저장소에서 npm run build를 실행하고 1분 뒤 status를 부르면 남은 지시부터 이어서 합니다. 같은 지시를 다시 보내지 마세요.";
      return { job, state: { ...state, state: "failed", text: null, error } };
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
    const expired = last !== undefined && Date.now() - last.at >= SPAWN_RESET_MS;
    if (last && last.count >= MAX_SPAWNS && !expired) return false;
    const count = last && !expired ? last.count : 0;
    this.spawns.set(jobId, { count: count + 1, at: Date.now() });
    this.spawnRunner(jobId);
    return true;
  }

  private async removeOldJobs(): Promise<void> {
    const limit = Date.now() - KEEP_FINISHED_MS;
    for (const jobId of await this.store.listJobIds()) {
      const state = await this.store.readState(jobId).catch(() => null);
      if (!state || state.state === "running" || !(Date.parse(state.updatedAt) < limit)) continue;
      if ((await this.store.inbox(jobId)).some((entry) => entry.kind !== "answer")) continue;
      const lock = await acquireLock(jobId);
      if (!lock) continue;
      try {
        // 잠금을 얻기 전에 다른 실행기가 새 턴을 끝냈을 수 있다.
        const latest = await this.store.readState(jobId);
        if (!latest || latest.state === "running" || !(Date.parse(latest.updatedAt) < limit))
          continue;
        const job = await this.store.readJob(jobId);
        // 요약을 남기지 못하면 지우지 않는다. 기록부의 분모가 조용히 줄기 때문이다.
        if (job) await archiveJob(this.store.home, factsOf(job, latest));
        await this.store.remove(jobId);
      } finally {
        await lock.release();
      }
    }
  }
}

function visible(state: JobStateFile): Pick<AnswerOutcome, "state" | "approvals"> {
  const approvals = state.state === "running" ? (state.approvals ?? []) : [];
  return { state: approvals.length ? "needs_permission" : state.state, approvals };
}

function pause(deadline: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.min(100, deadline - Date.now())));
}

function notFound(jobId: string): EngineError {
  if (!jobId.startsWith("vc-")) {
    return new EngineError(
      "job_not_found",
      `작업 "${jobId}"는 Paseo로 맡긴 옛 작업이라 볼 수 없습니다. 같은 일을 새로 맡기세요.`,
    );
  }
  return new EngineError(
    "job_not_found",
    `작업 "${jobId}"를 찾지 못했습니다(끝난 지 30일이 지난 작업은 지워집니다). assign이 돌려준 작업 ID를 그대로 넣었는지 확인하세요.`,
  );
}

/** 파일 오류를 엔진 오류로 바꾼다. 그래야 wait와 gather가 이 일만 따로 알리고 나머지를 계속 본다. */
function unreadable(jobId: string, cause: unknown): EngineError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new EngineError(
    "engine_unavailable",
    `작업 "${jobId}"의 기록을 읽거나 쓰지 못했습니다(${detail}). 잠시 뒤 다시 시도하고, 반복되면 하루에게 알리세요.`,
    { cause },
  );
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
