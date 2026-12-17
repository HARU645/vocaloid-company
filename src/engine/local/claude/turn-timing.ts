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

  /** null이면 다음 메시지까지 기다린다. notice가 있으면 시한에 남은 작업을 끈다. */
  plan(now: number, hasAnswer: boolean, pending: boolean): { ms: number; notice?: string } | null {
    if (!hasAnswer || this.running) return null;
    const count = this.tasks.size;
    if (!count) {
      if (pending) return { ms: UNCONFIRMED_MS };
      return { ms: this.followUp ? FOLLOW_UP_MS : 0 };
    }
    const agents = [...this.tasks.values()].filter((type) => type === "local_agent").length;
    if (agents === count)
      return {
        ms: Math.max(0, this.lastMessage + AGENT_IDLE_MS - now),
        notice: `[1시간 동안 응답이 없는 백그라운드 서브에이전트 ${count}개를 껐습니다]`,
      };
    if (agents) return null;
    return {
      ms: Math.max(0, this.lastChange + BACKGROUND_SHELL_MS - now),
      notice: `[끝나지 않은 백그라운드 명령 ${count}개를 껐습니다]`,
    };
  }
}
