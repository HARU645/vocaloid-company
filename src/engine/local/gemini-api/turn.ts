// 턴 하나. model 차례를 잡고, interaction을 만들어 기다리고, 한도나 일시 오류면 같은 요청으로 다시 만든다.
// 실패한 interaction은 이어 받을 수 없으므로(previous_interaction_id는 완료된 것만 받는다) 대화 ID는 완료된 것만 돌려준다.
import type { Phase, Progress } from "../../types.js";
import type { TurnInput, TurnOutcome } from "../driver.js";
import { acquireLock, type Lock } from "../lock.js";
import { ApiFailure, type InteractionsClient, type Sleep } from "./client.js";
import {
  describeFailure,
  type Failure,
  fromInteraction,
  missingId,
  RETRY_LIMIT,
  tooLong,
} from "./errors.js";
import { backoffMs, type Cooldown, MAX_RECREATIONS, MAX_WAIT_MS } from "./pacing.js";
import { ERROR_KEY, type Interaction, outputText, REQUEST_KEY, usageLine } from "./protocol.js";

const FAST_POLL_MS = 5_000;
const SLOW_POLL_MS = 15_000;
const FAST_POLL_FOR_MS = 60_000;
const MAX_RUN_MS = 45 * 60_000;
const LOCK_RETRY_MS = 2_000;

export interface TurnClock {
  sleep: Sleep;
  now: () => number;
  random: () => number;
}

export interface TurnPlan {
  input: TurnInput;
  model: string;
  body: Record<string, unknown>;
  lockName: string;
  cooldown: Cooldown;
  keyHint: string;
  clock: TurnClock;
  /** 받은 HTTP 상태를 진단 정보에 남기는 client를 만든다 */
  client(onStatus: (status: number) => void): InteractionsClient;
}

type Attempt =
  | { kind: "done"; interaction: Interaction }
  | { kind: "failed"; failure: Failure }
  | { kind: "cancelled" };

export class GeminiTurn {
  private readonly progress: Required<Omit<Progress, "recent" | "message">>;
  private readonly client: InteractionsClient;
  private readonly signal: AbortSignal;

  constructor(private readonly plan: TurnPlan) {
    this.signal = plan.input.signal;
    this.progress = {
      lastTool: "gemini-api",
      toolCalls: 0,
      lastActivityAt: null,
      phase: "queued",
      requests: 0,
      retries: 0,
      retryReason: null,
      lastHttpStatus: null,
      lastOkAt: null,
      nextRetryAt: null,
      waitedMs: 0,
    };
    this.client = plan.client((status) => {
      this.progress.lastHttpStatus = status;
      if (status >= 200 && status < 300) this.progress.lastOkAt = this.iso();
      this.report();
    });
  }

  async run(): Promise<TurnOutcome> {
    this.report();
    const lock = await this.takeTurn();
    if (!lock) return this.end("cancelled", null, null);
    try {
      for (;;) {
        if (!(await this.waitCooldown())) return this.end("cancelled", null, null);
        const attempt = await this.attempt();
        if (attempt.kind === "cancelled") return this.end("cancelled", null, null);
        if (attempt.kind === "done") {
          const text = outputText(attempt.interaction);
          // 글이 비어도 완료된 interaction이라 다음 턴이 이어 받을 수 있다.
          const id = attempt.interaction.id ?? null;
          if (text === "")
            return this.end(
              "failed",
              null,
              "Gemini API가 답을 비워 보냈습니다. steer로 다시 물어보세요.",
              id,
            );
          return this.end("done", text, null, id);
        }
        const { failure } = attempt;
        this.log(ERROR_KEY, {
          kind: failure.kind,
          http_status: failure.httpStatus,
          interaction_status: failure.interactionStatus,
          raw: failure.raw,
        });
        const delay =
          failure.retryDelayMs ?? backoffMs(this.progress.retries, this.plan.clock.random);
        const allowed = Math.min(RETRY_LIMIT[failure.kind], MAX_RECREATIONS);
        if (this.progress.retries >= allowed || this.progress.waitedMs + delay > MAX_WAIT_MS)
          return this.end("failed", null, this.describe(failure));
        this.progress.retries++;
        this.progress.retryReason = failure.kind;
        await this.plan.cooldown.extend(this.plan.clock.now() + delay);
      }
    } finally {
      await lock.release();
    }
  }

  /** 같은 model의 다른 작업이 끝날 때까지 기다린다. 중단되면 null */
  private async takeTurn(): Promise<Lock | null> {
    for (;;) {
      if (this.signal.aborted) return null;
      const lock = await acquireLock(this.plan.lockName);
      if (lock) return lock;
      this.setPhase("queued");
      await this.plan.clock.sleep(LOCK_RETRY_MS, this.signal);
    }
  }

  /** 이 작업이나 다른 작업이 한도에 걸려 정한 시각까지 쉰다. 중단되면 false */
  private async waitCooldown(): Promise<boolean> {
    const until = await this.plan.cooldown.until();
    const now = this.plan.clock.now();
    if (until !== null && until > now) {
      this.progress.nextRetryAt = new Date(until).toISOString();
      this.setPhase(this.progress.retries > 0 ? "retrying" : "queued");
      await this.plan.clock.sleep(until - now, this.signal);
      this.progress.waitedMs += until - now;
      this.progress.nextRetryAt = null;
    }
    return !this.signal.aborted;
  }

  private async attempt(): Promise<Attempt> {
    this.setPhase("running");
    this.progress.requests++;
    this.log(REQUEST_KEY, { model: this.plan.model, retry: this.progress.retries });
    let interaction: Interaction;
    try {
      interaction = await this.client.create(this.plan.body);
    } catch (error) {
      return this.caught(error, null);
    }
    const id = interaction.id;
    if (typeof id !== "string" || id === "") return { kind: "failed", failure: missingId() };
    this.touch();
    this.setPhase("waiting_api");
    const started = this.plan.clock.now();
    while (interaction.status === "in_progress") {
      const elapsed = this.plan.clock.now() - started;
      if (elapsed >= MAX_RUN_MS) {
        await this.client.cancel(id);
        return { kind: "failed", failure: tooLong(Math.round(elapsed / 60_000)) };
      }
      await this.plan.clock.sleep(
        elapsed < FAST_POLL_FOR_MS ? FAST_POLL_MS : SLOW_POLL_MS,
        this.signal,
      );
      if (this.signal.aborted) {
        await this.client.cancel(id);
        return { kind: "cancelled" };
      }
      try {
        interaction = await this.client.get(id, this.signal);
      } catch (error) {
        return this.caught(error, id);
      }
    }
    this.touch();
    const usage = usageLine(interaction);
    if (usage !== null) this.plan.input.onRaw(usage);
    if (interaction.status === "completed") return { kind: "done", interaction };
    return { kind: "failed", failure: fromInteraction(interaction) };
  }

  /** 상태를 묻다 실패하면 interaction이 아직 돌고 있을 수 있어 끊고 다시 만든다. 두 개가 함께 돌지 않게 한다 */
  private async caught(error: unknown, runningId: string | null): Promise<Attempt> {
    if (runningId !== null) await this.client.cancel(runningId);
    if (this.signal.aborted) return { kind: "cancelled" };
    if (error instanceof ApiFailure) return { kind: "failed", failure: error.failure };
    throw error;
  }

  private describe(failure: Failure): string {
    return describeFailure(failure, {
      retries: this.progress.retries,
      keyHint: this.plan.keyHint,
      now: new Date(this.plan.clock.now()),
    });
  }

  private end(
    outcome: TurnOutcome["outcome"],
    text: string | null,
    error: string | null,
    completedId: string | null = null,
  ): TurnOutcome {
    if (completedId !== null) this.plan.input.onConversation(completedId);
    return {
      outcome,
      conversationId: completedId ?? this.plan.input.conversationId,
      text,
      error,
      refusals: [],
    };
  }

  private log(key: string, value: Record<string, unknown>): void {
    this.plan.input.onRaw(JSON.stringify({ [key]: { at: this.iso(), ...value } }));
  }

  private touch(): void {
    this.progress.lastActivityAt = this.iso();
    this.report();
  }

  private setPhase(phase: Phase): void {
    this.progress.phase = phase;
    this.report();
  }

  private report(): void {
    this.plan.input.onProgress({ ...this.progress });
  }

  private iso(): string {
    return new Date(this.plan.clock.now()).toISOString();
  }
}
