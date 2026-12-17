// 턴이 도는 동안 inbox를 본다. 중단, 승인 답, 도는 중 지시를 순서대로 처리한다.
import type { ApprovalDesk } from "./approval-desk.js";
import type { SteerTurn } from "./driver.js";
import type { InboxEntry, JobStore } from "./job-store.js";

export interface InboxWatcherOptions {
  store: JobStore;
  jobId: string;
  /** 턴을 시작할 때 가져간 지시. 이보다 뒤의 중단만 이 턴의 것이다 */
  initial: readonly string[];
  pollMs: number;
  desk: ApprovalDesk;
  /** 한 번만 부른다. 실행기가 signal을 abort한다 */
  onCancel: () => void;
  /** 이 턴이 가져간 지시 전체를 state.json에 쓴다. 쓰지 못하면 던진다 */
  saveTaken: (names: string[]) => Promise<void>;
  saveDelivered?: (names: string[]) => Promise<void>;
}

export class InboxWatcher {
  private names: string[];
  private steer: SteerTurn | null = null;
  private stopped = false;
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;

  constructor(private readonly options: InboxWatcherOptions) {
    this.names = [...options.initial];
  }

  get taken(): readonly string[] {
    return this.names;
  }

  get delivered(): string[] {
    return this.names.slice(this.options.initial.length);
  }

  start(): void {
    if (this.stopped || this.timer) return;
    this.timer = setInterval(() => {
      if (this.polling || this.stopped) return;
      this.polling = this.poll()
        .catch(() => undefined)
        .finally(() => {
          this.polling = undefined;
        });
    }, this.options.pollMs);
  }

  setSteer(steer: SteerTurn | null): void {
    this.steer = steer;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.polling;
  }

  private checkCancel(entries: readonly InboxEntry[]): boolean {
    if (this.stopped) return true;
    const newest = this.options.initial.at(-1) ?? "";
    if (!entries.some((entry) => entry.kind === "cancel" && entry.name > newest)) return false;
    this.stopped = true;
    clearInterval(this.timer);
    this.options.onCancel();
    return true;
  }

  private async poll(): Promise<void> {
    const { store, jobId, desk } = this.options;
    const entries = await store.inbox(jobId);
    if (this.checkCancel(entries)) return;

    for (const { name, kind } of entries) {
      if (kind !== "answer") continue;
      const answer = await store.readAnswer(jobId, name);
      if (answer) {
        if (this.checkCancel(await store.inbox(jobId))) return;
        await desk.answer(answer, name);
      }
      await store.archive(jobId, [name]);
    }
    await desk.expire();

    for (const { name, kind } of entries) {
      if (kind !== "prompt" || this.names.includes(name)) continue;
      if (!this.steer || (await store.readGrants(jobId, name))) return;
      const text = await store.readPrompt(jobId, name);
      if (!(await this.deliver(name, text))) return;
    }
  }

  private async deliver(id: string, text: string): Promise<boolean> {
    const { store, jobId, saveTaken, saveDelivered } = this.options;
    const next = [...this.names, id];
    await saveTaken(next);
    try {
      if (this.checkCancel(await store.inbox(jobId))) return false;
      if (!(await this.steer?.({ id, text }))) {
        this.steer = null;
        return false;
      }
      this.names = next;
      await saveDelivered?.(this.delivered);
      return true;
    } finally {
      if (this.names !== next) await saveTaken(this.names);
    }
  }
}
