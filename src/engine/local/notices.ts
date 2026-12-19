// 하루에게 가는 알림을 언제 보낼지 정한다. 지휘자가 이미 처리한 일은 보내지 않고, 함께 맡긴 일은 다 끝난 뒤 한 번에 보낸다.
import { createHash } from "node:crypto";
import type { GroupMember, JobNotice } from "../types.js";
import type { JobRecord, JobStateFile, JobStore } from "./job-store.js";
import { isLocked } from "./lock.js";

export type SendNotice = (notice: JobNotice) => Promise<{ channel: string; detail: string }[]>;

export interface NoticePolicy {
  notify: SendNotice | undefined;
  /** 이만큼 기다렸다가 지휘자가 아직 처리하지 않았을 때만 보낸다. 0이면 바로 보낸다 */
  graceMs: number;
  /** 함께 맡긴 일을 다 끝난 뒤 한 번에 알린다 */
  groupBatches: boolean;
}

/** 턴 하나 동안의 알림. 보내는 동안 다음 일을 막지 않고, 턴이 끝날 때 모두 끝나기를 기다린다. */
export class TurnNotices {
  private readonly sending: Promise<void>[] = [];
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly store: JobStore,
    private readonly job: JobRecord,
    private readonly policy: NoticePolicy,
  ) {}

  send(event: JobNotice["event"], state: JobStateFile): void {
    const { notify } = this.policy;
    if (!notify) return;
    this.sending.push(deliver(this.store, this.job.id, notify, noticeOf(this.job, event, state)));
  }

  /** 기다리는 동안 지휘자가 답하면 보내지 않는다. 턴이 먼저 끝나면 답이 필요 없으므로 보내지 않는다. */
  sendUnlessHandled(
    event: JobNotice["event"],
    current: () => JobStateFile,
    handled: () => boolean,
  ) {
    if (this.policy.graceMs <= 0) {
      this.send(event, current());
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!handled()) this.send(event, current());
    }, this.policy.graceMs);
    this.timers.add(timer);
  }

  async settle(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    await Promise.all(this.sending);
  }
}

/**
 * 끝난 턴을 알린다. 중단된 턴은 그 일은 알리지 않고, 묶음이면 먼저 끝나 이 일을 기다리던 다른 일을 알린다. 실행기가 잠금을 놓은 뒤에 불러야 기다리는 동안 들어온 새 지시가 막히지 않는다.
 * 그 사이 다음 턴이 시작됐거나 지휘자가 결과를 받아 갔으면 보내지 않는다.
 */
export async function notifyFinished(
  store: JobStore,
  job: JobRecord,
  finished: JobStateFile,
  policy: NoticePolicy,
): Promise<void> {
  const { notify } = policy;
  const reportable = finished.state === "done" || finished.state === "failed";
  const grouped = Boolean(job.batch) && policy.groupBatches;
  if (!notify || finished.state === "running" || (!reportable && !grouped)) return;
  if (policy.graceMs > 0) await new Promise((resolve) => setTimeout(resolve, policy.graceMs));
  const latest = await store.readState(job.id).catch(() => null);
  if (latest?.updatedAt !== finished.updatedAt) return;

  if (!job.batch || !grouped) {
    const { state } = finished;
    if ((state !== "done" && state !== "failed") || (await collected(store, job.id, finished)))
      return;
    await deliver(store, job.id, notify, noticeOf(job, state, finished));
    return;
  }
  const members = await batchMembers(store, job.batch);
  // 아직 도는 일이 있으면 그 일이 끝날 때 함께 알린다. 실행기가 죽어 running으로 남은 일은 기다리지 않는다.
  if (!members) return;
  for (const m of members) if (m.state.state === "running" && (await isLocked(m.job.id))) return;
  const unseen: Member[] = [];
  for (const member of members) {
    const { state } = member.state;
    if (
      (state === "done" || state === "failed") &&
      !(await collected(store, member.job.id, member.state))
    )
      unseen.push(member);
  }
  const first = unseen[0];
  if (!first) return;
  // 마지막 둘이 거의 함께 끝나면 두 실행기가 모두 여기까지 온다.
  const turns = members.map((m) => `${m.job.id}@${m.state.updatedAt}`).sort();
  const key = createHash("sha256").update(turns.join("\n")).digest("hex").slice(0, 16);
  const owner = members.map((m) => m.job.id).sort()[0] ?? job.id;
  if (!(await store.claim(owner, `batch-notice-${key}`).catch(() => false))) return;
  const notice =
    unseen.length === 1
      ? noticeOf(first.job, first.state.state as "done" | "failed", first.state)
      : groupNotice(unseen);
  await deliver(store, notice.jobId, notify, notice);
}

interface Member {
  job: JobRecord;
  state: JobStateFile;
}

/** 묶음의 일들. 아직 턴을 시작하지 않아 상태가 없는 일이 있으면 null이다. 그 일이 끝날 때 알린다. */
async function batchMembers(store: JobStore, batch: string): Promise<Member[] | null> {
  const members: Member[] = [];
  for (const id of await store.listJobIds()) {
    const job = await store.readJob(id).catch(() => null);
    if (job?.batch !== batch) continue;
    const state = await store.readState(id).catch(() => null);
    if (!state) return null;
    members.push({ job, state });
  }
  return members;
}

async function collected(store: JobStore, jobId: string, state: JobStateFile): Promise<boolean> {
  return (await store.collectedTurn(jobId).catch(() => null)) === state.updatedAt;
}

function noticeOf(job: JobRecord, event: JobNotice["event"], state: JobStateFile): JobNotice {
  const at = new Date().toISOString();
  const started = Date.parse(state.turnStartedAt ?? at);
  // 끝난 턴은 기다린 시간을 빼고 턴 길이만 잰다. quiet_under_seconds가 이 값을 본다.
  const end = event === "done" || event === "failed" ? Date.parse(state.updatedAt) : Date.parse(at);
  return {
    event,
    jobId: job.id,
    provider: job.provider,
    role: job.role ?? null,
    title: job.title,
    elapsedMs: Math.max(0, end - started),
    error: event === "failed" ? state.error : null,
    lastActivityAt: state.progress.lastActivityAt,
    at,
  };
}

function groupNotice(members: Member[]): JobNotice {
  const notices = members.map((m) => noticeOf(m.job, m.state.state as "done" | "failed", m.state));
  const failed = notices.find((n) => n.event === "failed");
  const lead = failed ?? (notices[0] as JobNotice);
  const group: GroupMember[] = notices.map((n) => ({
    jobId: n.jobId,
    provider: n.provider,
    role: n.role,
    title: n.title,
    state: n.event as GroupMember["state"],
  }));
  return { ...lead, elapsedMs: Math.max(...notices.map((n) => n.elapsedMs)), group };
}

async function deliver(
  store: JobStore,
  jobId: string,
  notify: SendNotice,
  notice: JobNotice,
): Promise<void> {
  const failures = await notify(notice).catch((error: unknown) => [
    { channel: "notify", detail: error instanceof Error ? error.name : "error" },
  ]);
  for (const { channel, detail } of failures) {
    const line = JSON.stringify({
      notify_error: { at: notice.at, channel, event: notice.event, detail },
    });
    await store.appendEvent(jobId, line).catch(() => undefined);
  }
}
