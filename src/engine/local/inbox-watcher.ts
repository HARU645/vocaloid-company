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
  private receiver: { steer: SteerTurn } | null = null;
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
    this.receiver = steer ? { steer } : null;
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
      if (!this.receiver || this.stopped || (await store.readGrants(jobId, name))) return;
      const text = await store.readPrompt(jobId, name);
      if (!(await this.deliver(name, text))) return;
    }
  }

  private async deliver(id: string, text: string): Promise<boolean> {
    const receiver = this.receiver;
    if (!receiver || this.stopped) return false;
    const next = [...this.names, id];
    await this.options.saveTaken(next);
    try {
      // taken을 쓰는 동안에도 중단이나 턴 종료가 올 수 있다.
      const entries = await this.options.store.inbox(this.options.jobId);
      if (this.checkCancel(entries) || this.receiver !== receiver) return false;
      if (!(await receiver.steer({ id, text }))) {
        // 응답을 기다리는 동안 새로 열린 수신 함수는 유지한다.
        if (this.receiver === receiver) this.receiver = null;
        return false;
      }
      this.names = next;
      await this.options.saveDelivered?.(this.delivered);
      return true;
    } finally {
      if (this.names !== next) await this.options.saveTaken([...this.names]);
    }
  }
}
