// 도는 턴의 감시 타이머. 실행기 생존 신호를 쓰고, 모델 활동이 오래 없으면 한 번 알린다. 일을 멈추지는 않는다.
import { HEARTBEAT_MS, judgeHealth } from "./health.js";
import type { StateWriter } from "./state-writer.js";

export interface TurnWatchOptions {
  writer: StateWriter;
  stallAfterMs: number | undefined;
  intervalMs?: number;
  now?: () => number;
  /** 이 턴에서 처음 멈춤으로 판정했을 때 한 번 부른다 */
  onStalled(at: string): void;
}

export class TurnWatch {
  private timer: NodeJS.Timeout | undefined;
  private ticking = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly options: TurnWatchOptions) {
    this.now = options.now ?? Date.now;
  }

  start(): void {
    this.timer = setInterval(() => {
      this.ticking = this.ticking.then(() => this.tick());
    }, this.options.intervalMs ?? HEARTBEAT_MS);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.ticking;
  }

  /** 쓰기가 실패해도 일은 계속한다. */
  async tick(): Promise<void> {
    const { writer } = this.options;
    const at = new Date(this.now()).toISOString();
    await writer.update({ heartbeatAt: at }).catch(() => undefined);
    const state = writer.current();
    if (state.stalledAt) return;
    if (judgeHealth(state, this.options.stallAfterMs, this.now()) !== "stalled") return;
    const saved = await writer
      .update({ stalledAt: at, notified: [...(state.notified ?? []), "stalled"] })
      .then(() => true)
      .catch(() => false);
    if (saved) this.options.onStalled(at);
  }
}
