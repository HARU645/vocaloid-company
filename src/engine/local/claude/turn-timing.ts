import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

/** 백그라운드 작업이 끝나고 모델이 다시 호출되는지 기다린다. */
export const FOLLOW_UP_MS = 3000;
export const UNCONFIRMED_MS = 10_000;
export const BACKGROUND_SHELL_MS = 10 * 60_000;
const AGENT_IDLE_MS = 60 * 60_000;

export class TurnTiming {
  running = false;
  private tasks = new Map<string, string>();
  private lastChange = 0;
  private lastMessage = 0;
  private finishedInTurn = false;
  private followUp = false;

  accept(message: SDKMessage, now: number) {
    this.lastMessage = now;
    if (
      (message.type === "system" && message.subtype === "init") ||
      (message.type === "assistant" && message.parent_tool_use_id === null)
    ) {
      this.running = true;
    } else if (message.type === "result") {
      this.running = false;
      this.lastChange = now;
      this.followUp = this.finishedInTurn;
      this.finishedInTurn = false;
    } else if (message.type === "system" && message.subtype === "background_tasks_changed") {
      const next = new Map<string, string>();
      for (const task of message.tasks) {
        if (!task.ambient) next.set(task.run_id ?? task.task_id, task.task_type);
      }
      const removed = [...this.tasks.keys()].some((id) => !next.has(id));
      if (
        removed ||
        next.size !== this.tasks.size ||
        [...next].some(([id, type]) => type !== this.tasks.get(id))
      )
        this.lastChange = now;
      if (removed) {
        this.followUp = true;
        if (this.running) this.finishedInTurn = true;
      }
      this.tasks = next;
    }
  }

  // 에이전트는 셸보다 오래 걸릴 수 있다. 메시지가 계속 오면 시한을 두지 않는다.
  idleMs(now: number): number | null {
    if (!this.tasks.size || [...this.tasks.values()].some((type) => type !== "local_agent"))
      return null;
    return Math.max(0, this.lastMessage + AGENT_IDLE_MS - now);
  }

  quietMs(now: number, pending: boolean): number | null {
    if (this.running) return null;
    if (this.tasks.size) {
      if ([...this.tasks.values()].includes("local_agent"))
        return this.idleMs(now) === 0 ? 0 : null;
      return Math.max(0, this.lastChange + BACKGROUND_SHELL_MS - now);
    }
    if (pending) return UNCONFIRMED_MS;
    return this.followUp ? FOLLOW_UP_MS : 0;
  }

  expired(now: number): string | null {
    if (!this.tasks.size || this.quietMs(now, false) !== 0) return null;
    return this.idleMs(now) === 0
      ? `[1시간 동안 응답이 없는 백그라운드 서브에이전트 ${this.tasks.size}개를 껐습니다]`
      : `[끝나지 않은 백그라운드 명령 ${this.tasks.size}개를 껐습니다]`;
  }
}
