// Paseo 데몬 어댑터. Paseo 의존은 src/engine/paseo/ 안에만 둔다.
import { createPaseoApi, type PaseoAgent, type PaseoApi } from "@getpaseo/client";
// 중단(cancelAgent)은 공개 API의 에이전트 핸들에 없어서 내부 클라이언트를 직접 쓴다 (decisions.md 2026-12-14).
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { assertDirectory } from "../cwd.js";
import {
  type AnswerOutcome,
  type CancelOutcome,
  type Engine,
  EngineError,
  type Grants,
  type JobResult,
  type JobStatus,
  type ModeCheck,
  type StartJobInput,
  type SteerDelivery,
} from "../types.js";
import {
  applySystemPrompt,
  chooseMode,
  fromPaseoProvider,
  hasCancelledLabel,
  isOwnedAgent,
  NETWORK_LABEL_KEY,
  networkLabelValue,
  OWNER_LABEL_KEY,
  OWNER_LABEL_VALUE,
  pickDefaultModel,
  planWorker,
  providerRefusal,
  readNetworkLabel,
  steerRefusal,
  toCapabilities,
  toJobState,
  toPaseoProvider,
  unsupervisedModeRefusal,
  withCancelledLabel,
} from "./mapping.js";

export const DEFAULT_PASEO_URL = "ws://127.0.0.1:6767/ws";

export interface PaseoEngineOptions {
  url?: string;
  password?: string;
  connectTimeoutMs?: number;
}

export class PaseoEngine implements Engine {
  private readonly url: string;
  private readonly password: string | undefined;
  private readonly connectTimeoutMs: number;
  private client: DaemonClient | null = null;
  private api: PaseoApi | null = null;
  private readonly cancelled = new Set<string>();

  constructor(options: PaseoEngineOptions = {}) {
    this.url = options.url ?? DEFAULT_PASEO_URL;
    this.password = options.password;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
  }

  async start(input: StartJobInput): Promise<{ jobId: string }> {
    await assertDirectory(input.cwd);
    const plan = planWorker(input.provider, input.cwd, input.network);
    const paseoProvider = toPaseoProvider(input.provider);
    if (!plan.ok) throw new EngineError("invalid_input", plan.reason);
    if (paseoProvider === null) {
      throw new EngineError("invalid_input", providerRefusal(input.provider));
    }
    const api = await this.connect();
    return this.call(async () => {
      const [mode, models] = await Promise.all([
        this.resolveMode(api, input.provider, input.mode),
        input.model === undefined ? api.providers.listModels(paseoProvider) : null,
      ]);
      if (!mode.ok) throw new EngineError("invalid_input", mode.reason);

      const model = input.model ?? (models ? pickDefaultModel(models.models ?? []) : null);
      if (!model) {
        throw new EngineError(
          "invalid_input",
          `공급자 "${input.provider}"의 기본 모델을 찾지 못했습니다. model을 직접 지정하세요.`,
        );
      }

      const parts = applySystemPrompt(input.provider, input.prompt, input.systemPrompt);
      const agent = await api.agents.create({
        config: {
          provider: `${paseoProvider}/${model}`,
          modeId: mode.mode,
          // SDK의 options 칸이 데몬의 config.providerOptions로 간다.
          options: plan.providerOptions,
          ...(plan.toolPolicy !== undefined ? { toolPolicy: plan.toolPolicy } : {}),
          ...(input.thinking !== undefined ? { thinkingOptionId: input.thinking } : {}),
          ...(parts.systemPrompt !== undefined ? { systemPrompt: parts.systemPrompt } : {}),
        },
        cwd: input.cwd,
        prompt: parts.prompt,
        ...(input.title !== undefined ? { title: input.title } : {}),
        labels: {
          [OWNER_LABEL_KEY]: OWNER_LABEL_VALUE,
          [NETWORK_LABEL_KEY]: networkLabelValue(input.network),
        },
      });
      return { jobId: agent.id };
    });
  }

  async checkMode(provider: string, mode?: string): Promise<ModeCheck> {
    const api = await this.connect();
    return this.call(() => this.resolveMode(api, provider, mode));
  }

  async steer(jobId: string, text: string): Promise<{ delivery: SteerDelivery }> {
    const agent = await this.snapshot(jobId);
    const refusal = steerRefusal(agent);
    if (refusal !== null) throw new EngineError("invalid_input", refusal);
    const client = this.client;
    if (!client) throw unavailable(this.url);
    return this.call(async () => {
      const receipt = await client.sendAgentMessage(jobId, text, { activeTurnBehavior: "steer" });
      // 중단한 일에 지시를 보내면 새 턴이 돈다. 중단 표시를 남겨 두면 그 턴이 끝나도 cancelled로 읽힌다.
      if (this.cancelled.delete(jobId) || hasCancelledLabel(agent)) {
        await client.updateAgent(jobId, { labels: withCancelledLabel(agent.labels, false) });
      }
      return { delivery: receipt.deliveryStatus === "queued" ? "queued" : "applied" };
    });
  }

  async grant(jobId: string): Promise<Grants> {
    throw new EngineError(
      "invalid_input",
      `작업 "${jobId}"는 Codex나 Claude의 일이라 중간에 권한을 열 수 없습니다. 필요한 폴더를 cwd로, 도메인을 network로 정해 새로 맡기세요.`,
    );
  }

  async answer(jobId: string): Promise<AnswerOutcome> {
    throw new EngineError(
      "invalid_input",
      `작업 "${jobId}"는 Paseo 작업이라 여기서 승인할 수 없습니다. 새로 맡기세요.`,
    );
  }

  async cancel(jobId: string): Promise<CancelOutcome> {
    const agent = await this.snapshot(jobId);
    const client = this.client;
    if (!client) throw unavailable(this.url);
    await this.call(() => client.cancelAgent(jobId));
    this.cancelled.add(jobId);
    // 중단 자체는 이미 됐으므로 라벨 쓰기 실패로 cancel을 실패시키지 않는다. 이 프로세스 안에서는 위의 Set이 대신한다.
    await client
      .updateAgent(jobId, { labels: withCancelledLabel(agent.labels, true) })
      .catch(() => undefined);
    return { state: "cancelled", droppedInstructions: null };
  }

  async status(jobId: string): Promise<JobStatus> {
    const agent = await this.snapshot(jobId);
    return {
      jobId,
      state: toJobState(agent, this.cancelled.has(jobId)),
      provider: fromPaseoProvider(agent.provider),
      model: agent.model ?? null,
      mode: agent.currentModeId ?? null,
      cwd: agent.cwd ?? null,
      createdAt: agent.createdAt ?? null,
      updatedAt: agent.updatedAt ?? null,
      error: agent.lastError ?? null,
      approvals: [],
      capabilities: toCapabilities(agent.capabilities),
      network: readNetworkLabel(agent.labels),
      progress: null,
      refusals: null,
      grants: null,
      edited: null,
    };
  }

  async result(jobId: string): Promise<JobResult> {
    const agent = await this.snapshot(jobId);
    const state = toJobState(agent, this.cancelled.has(jobId));
    if (state !== "done" && state !== "failed") {
      return {
        jobId,
        state,
        text: null,
        error: agent.lastError ?? null,
        network: readNetworkLabel(agent.labels),
        refusals: null,
      };
    }
    const api = await this.connect();
    // 끝난 에이전트에 waitForFinish를 부르면 기다리지 않고 마지막 답변을 돌려준다 (2026-12-14 실측, 1ms).
    const finished = await this.call(() => api.agents.ref(jobId).waitForFinish(5000));
    return {
      jobId,
      state,
      text: finished.lastMessage,
      error: finished.error ?? agent.lastError ?? null,
      network: readNetworkLabel(agent.labels),
      refusals: null,
    };
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.api = null;
    if (client) await client.close().catch(() => undefined);
  }

  private async resolveMode(
    api: PaseoApi,
    provider: string,
    requested: string | undefined,
  ): Promise<ModeCheck> {
    const paseoProvider = toPaseoProvider(provider);
    if (paseoProvider === null) return { ok: false, reason: providerRefusal(provider) };
    const modes = await api.providers.listModes(paseoProvider);
    const modeList = modes.modes ?? [];
    if (modes.error || modeList.length === 0) {
      return {
        ok: false,
        reason: `Paseo에 일꾼용 공급자 ${paseoProvider}가 없습니다${modes.error ? ` (${modes.error})` : ""}. README의 '일꾼 전용 공급자' 절대로 추가하세요.`,
      };
    }
    const choice = chooseMode(modeList, requested);
    if (!choice.ok) return choice;
    const refusal = unsupervisedModeRefusal(provider, choice.modeId);
    return refusal === null ? { ok: true, mode: choice.modeId } : { ok: false, reason: refusal };
  }

  private async snapshot(jobId: string): Promise<PaseoAgent> {
    const api = await this.connect();
    const refreshed = await this.call(async () => {
      try {
        return await api.agents.ref(jobId).refresh();
      } catch (error) {
        // 모르는 ID는 데몬이 RPC 오류로 답한다. 연결 문제는 call()이 따로 가려낸다.
        if (this.client?.getConnectionState().status === "connected") return null;
        throw error;
      }
    });
    if (!refreshed || !isOwnedAgent(refreshed.agent)) {
      throw new EngineError(
        "job_not_found",
        `작업 "${jobId}"를 찾지 못했습니다. assign이 돌려준 작업 ID를 그대로 넣었는지 확인하세요.`,
      );
    }
    return refreshed.agent;
  }

  private async connect(): Promise<PaseoApi> {
    if (this.client && this.api && this.client.getConnectionState().status === "connected") {
      return this.api;
    }
    await this.close();
    const client = new DaemonClient({
      url: this.url,
      clientId: `vocaloid-company-${process.pid}`,
      clientType: "cli",
      connectTimeoutMs: this.connectTimeoutMs,
      reconnect: { enabled: false },
      ...(this.password !== undefined ? { password: this.password } : {}),
    });
    try {
      await client.connect();
    } catch (error) {
      await client.close().catch(() => undefined);
      throw unavailable(this.url, error);
    }
    this.client = client;
    this.api = createPaseoApi(client);
    return this.api;
  }

  /** SDK 오류를 엔진 오류로 바꾼다. 연결이 끊긴 경우와 공급자 오류를 구분한다. */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof EngineError) throw error;
      if (this.client?.getConnectionState().status !== "connected") {
        await this.close();
        throw unavailable(this.url, error);
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new EngineError(
        "provider_error",
        `Paseo가 요청을 거절했습니다: ${detail}. 입력값(공급자, 모델, 사고 수준)을 확인하고 다시 시도하세요.`,
        { cause: error },
      );
    }
  }
}

function unavailable(url: string, cause?: unknown): EngineError {
  return new EngineError(
    "engine_unavailable",
    `Paseo 데몬(${url})에 연결할 수 없습니다. PC에서 Paseo 앱을 켠 뒤 다시 시도하세요.`,
    { cause },
  );
}
