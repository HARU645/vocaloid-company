// 도는 턴 하나의 승인 요청을 맡는다. 요청마다 ID와 시한을 붙이고, 답이 오면 기다리던 드라이버에게 돌려준다.
import { randomBytes } from "node:crypto";
import type { ApprovalAnswer, ApprovalRequest, PendingApproval, Refusal } from "../types.js";
import type { ApprovalDecision } from "./driver.js";
import type { ApprovalRecord } from "./job-store.js";

export const APPROVAL_TIMEOUT_MS = 60 * 60 * 1000;
const EXPIRED = { decision: "deny", reason: "1시간 안에 답이 없어 거절했습니다" } as const;

export interface ApprovalDeskOptions {
  timeoutMs?: number;
  now?: () => number;
  /** 기다리는 목록이 바뀔 때마다 state.json에 쓴다. 쓰지 못하면 던진다 */
  save: (pending: PendingApproval[], decisions: ApprovalRecord[]) => Promise<void>;
}

export class ApprovalDesk {
  /** 지휘자가 거절했거나 시한이 지난 요청 */
  readonly refusals: Refusal[] = [];

  private readonly waiting = new Map<string, (decision: ApprovalDecision) => void>();
  private pending: PendingApproval[] = [];
  private decisions: ApprovalRecord[] = [];
  private closed = false;
  private writing = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly options: ApprovalDeskOptions) {
    this.now = options.now ?? Date.now;
  }

  /** 답을 기다리는 시간은 저장 순서에 넣지 않는다. */
  request(request: ApprovalRequest): Promise<ApprovalDecision> {
    if (this.closed) return Promise.resolve({ decision: "aborted" });
    const now = this.now();
    let id: string;
    do {
      id = `req-${randomBytes(4).toString("hex")}`;
    } while (this.waiting.has(id) || this.decisions.some((record) => record.id === id));
    const item: PendingApproval = {
      ...request,
      id,
      requestedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + (this.options.timeoutMs ?? APPROVAL_TIMEOUT_MS)).toISOString(),
    };
    return new Promise((resolve) => {
      this.waiting.set(item.id, resolve);
      void this.enqueue(async () => {
        if (this.closed) return;
        const next = [...this.pending, item];
        try {
          await this.options.save(next, this.decisions);
          if (!this.closed) this.pending = next;
        } catch {
          this.finish(item, {
            decision: "deny",
            reason: "승인 요청을 저장하지 못해 거절했습니다. 허용된 방법으로 계속하세요.",
          });
        }
      });
    });
  }

  /** 목록에서 뺀 것을 저장한 뒤 드라이버에게 답을 준다. */
  answer(answer: ApprovalAnswer, by: string | null = null): Promise<boolean> {
    return this.enqueue(async () => {
      const item = this.pending.find((request) => request.id === answer.requestId);
      if (!item) return false;
      if (this.now() >= Date.parse(item.expiresAt)) return this.decide(item, EXPIRED);
      return this.decide(
        item,
        answer.decision === "allow"
          ? { decision: "allow" }
          : { decision: "deny", reason: answer.reason },
        by,
      );
    });
  }

  expire(): Promise<void> {
    return this.enqueue(async () => {
      const now = this.now();
      for (const item of this.pending) {
        if (Date.parse(item.expiresAt) <= now) await this.decide(item, EXPIRED);
      }
    });
  }

  close(): void {
    this.closed = true;
    for (const resolve of this.waiting.values()) resolve({ decision: "aborted" });
    this.waiting.clear();
    this.pending = [];
  }

  private async decide(
    item: PendingApproval,
    decision: Exclude<ApprovalDecision, { decision: "aborted" }>,
    by: string | null = null,
  ): Promise<boolean> {
    if (this.closed) return false;
    const next = this.pending.filter((request) => request !== item);
    const decisions = [...this.decisions, { id: item.id, decision: decision.decision, by }];
    await this.options.save(next, decisions);
    if (this.closed) return false;
    this.pending = next;
    this.decisions = decisions;
    this.finish(item, decision);
    return true;
  }

  private finish(item: PendingApproval, decision: ApprovalDecision): void {
    const resolve = this.waiting.get(item.id);
    if (!resolve) return;
    this.waiting.delete(item.id);
    if (decision.decision === "deny") {
      const reason = decision.reason ?? "지휘자가 거절했습니다";
      if (item.kind === "command") {
        this.refusals.push({ kind: "command", target: item.command ?? "", reason });
      } else {
        for (const file of item.files)
          this.refusals.push({ kind: "write", target: file.path, reason });
      }
    }
    resolve(decision);
  }

  private enqueue<T>(change: () => Promise<T>): Promise<T> {
    const result = this.writing.then(change);
    this.writing = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
