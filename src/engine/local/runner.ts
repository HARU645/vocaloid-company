// 실행기. 작업 하나의 잠금을 잡고, 쌓인 지시를 턴으로 돌리고, 결과를 state.json에 남긴다.
import { mergeGrants } from "../grants.js";
import type { Grants, JobNotice } from "../types.js";
import { APPROVAL_TIMEOUT_MS, ApprovalDesk } from "./approval-desk.js";
import type { TurnOutcome, WorkerDriver } from "./driver.js";
import { recordDuration } from "./durations.js";
import { InboxWatcher } from "./inbox-watcher.js";
import type { InboxEntry, JobRecord, JobStateFile, JobStore } from "./job-store.js";
import { acquireLock } from "./lock.js";
import { StateWriter } from "./state-writer.js";
import { TurnWatch } from "./turn-watch.js";

export const INTERRUPTED_MESSAGE =
  "PC가 꺼졌거나 실행기가 멈췄습니다. 작업 폴더의 변경을 확인한 뒤 steer로 이어서 시키세요.";

const POLL_MS = 300;
const KEPT_ERRORS = 5;
const UNCERTAIN_NOTICE =
  "[아래 지시는 앞 턴에 이미 전달됐을 수 있습니다. 대화에 있고 처리했으면 다시 하지 말고 남은 일만 하세요.]";

export interface RunnerOptions {
  /** inbox를 들여다보는 간격 */
  pollMs?: number;
  /** 승인 요청에 답이 없을 때 거절하기까지의 시간. 생략하면 1시간 */
  approvalTimeoutMs?: number;
  /** 하루에게 알린다. 채널과 설정은 엔진 밖에서 정한다. 실패는 던지지 않고 돌려준다 */
  notify?: SendNotice;
  /** 생존 신호와 멈춤 판정 간격. 생략하면 30초 */
  heartbeatMs?: number;
}

export type SendNotice = (notice: JobNotice) => Promise<{ channel: string; detail: string }[]>;

export async function runJob(
  store: JobStore,
  jobId: string,
  drivers: readonly WorkerDriver[],
  options: RunnerOptions = {},
): Promise<void> {
  const job = await store.readJob(jobId);
  if (!job) return;
  for (;;) {
    const lock = await acquireLock(jobId);
    if (!lock) return;
    try {
      await recover(store, job);
      let continuing = false;
      while (await runNextTurn(store, job, drivers, options, continuing)) {
        continuing = true;
      }
    } finally {
      await lock.release();
    }
    // 마지막 확인과 잠금 해제 사이에 들어온 지시는 서버가 "잠겨 있다"고 보고 지나쳤을 수 있다.
    if (!(await store.inbox(jobId)).some((e) => e.kind === "prompt")) return;
  }
}

export function initialState(job: JobRecord): JobStateFile {
  return {
    state: "running",
    conversationId: null,
    text: null,
    error: null,
    progress: { lastTool: null, toolCalls: 0, lastActivityAt: null },
    refusals: [],
    grants: job.grants,
    edited: [],
    taken: [],
    approvals: [],
    decisions: [],
    delivered: [],
    uncertain: [],
    droppedInstructions: 0,
    updatedAt: new Date().toISOString(),
  };
}

/** 앞 실행기가 도중에 죽었으면 그 턴은 다시 돌리지 않는다. 파일을 이미 고쳤을 수 있다. */
async function recover(store: JobStore, job: JobRecord): Promise<void> {
  const state = await store.readState(job.id);
  if (!state) return;
  if (state.state === "running") {
    await store.writeState(job.id, {
      ...state,
      state: "failed",
      error: INTERRUPTED_MESSAGE,
      approvals: [],
      updatedAt: new Date().toISOString(),
    });
  }
  await store.archive(job.id, state.taken);
}

/** 턴 하나를 돌린다. 돌릴 지시가 없으면 false. */
async function runNextTurn(
  store: JobStore,
  job: JobRecord,
  drivers: readonly WorkerDriver[],
  options: RunnerOptions,
  continuing: boolean,
): Promise<boolean> {
  const previous = (await store.readState(job.id)) ?? initialState(job);
  const entries = await store.inbox(job.id);
  const prompts = await applyCancels(store, job, previous, entries);
  await archiveAnswers(store, job.id, entries);
  if (prompts.length === 0) return false;

  const texts = await Promise.all(
    prompts.map(async (name) => {
      const text = await store.readPrompt(job.id, name);
      return previous.uncertain?.includes(name) ? `${UNCERTAIN_NOTICE}\n${text}` : text;
    }),
  );
  const added = await Promise.all(prompts.map((name) => store.readGrants(job.id, name)));
  const keepAnswer = continuing && previous.state === "done";
  const startedAt = new Date().toISOString();
  // 서버가 다음에 조회하기 전에 턴이 바뀌어도 방금 보낸 답과 지시를 확인할 수 있어야 한다.
  const decisionsBefore = continuing ? (previous.decisions ?? []) : [];
  const deliveredBefore = continuing ? (previous.delivered ?? []) : [];
  const state: JobStateFile = {
    ...initialState(job),
    text: keepAnswer ? previous.text : null,
    refusals: keepAnswer ? previous.refusals : [],
    decisions: decisionsBefore,
    delivered: deliveredBefore,
    conversationId: previous.conversationId,
    grants: added.reduce<Grants>((all, g) => (g ? mergeGrants(all, g) : all), previous.grants),
    edited: previous.edited ?? [],
    errors: previous.errors ?? [],
    taken: prompts,
    turnStartedAt: startedAt,
    heartbeatAt: startedAt,
    stalledAt: null,
    notified: [],
    ...(previous.lastTurnMs !== undefined ? { lastTurnMs: previous.lastTurnMs } : {}),
  };
  await store.writeState(job.id, state);

  const driver = drivers.find((d) => d.provider === job.provider);
  const controller = new AbortController();
  const writer = new StateWriter(store, job.id, state);
  const notices = new Notices(store, job, options.notify);
  const desk = new ApprovalDesk({
    timeoutMs: options.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS,
    save: async (approvals, decisions) => {
      const before = writer.current();
      const asking = (before.approvals ?? []).length === 0 && approvals.length > 0;
      await writer.update({
        approvals,
        decisions: [...decisionsBefore, ...decisions],
        ...(asking ? { notified: addEvent(before.notified, "needs_permission") } : {}),
      });
      if (asking) notices.send("needs_permission", writer.current());
    },
  });
  const watch = new TurnWatch({
    writer,
    stallAfterMs: driver?.stallAfterMs,
    ...(options.heartbeatMs !== undefined ? { intervalMs: options.heartbeatMs } : {}),
    onStalled: () => notices.send("stalled", writer.current()),
  });
  const watcher = new InboxWatcher({
    store,
    jobId: job.id,
    initial: prompts,
    pollMs: options.pollMs ?? POLL_MS,
    desk,
    saveTaken: (taken) => writer.update({ taken }),
    saveDelivered: (delivered) => writer.update({ delivered: [...deliveredBefore, ...delivered] }),
    onCancel: () => {
      desk.close();
      controller.abort();
    },
  });
  watcher.start();
  watch.start();
  let events: Promise<void> = Promise.resolve();
  let outcome: TurnOutcome;
  try {
    if (!driver) throw new Error(`공급자 "${job.provider}"의 드라이버가 없습니다`);
    outcome = await driver.runTurn({
      job,
      prompt: texts.join("\n\n"),
      conversationId: state.conversationId,
      grants: state.grants,
      signal: controller.signal,
      requestApproval: (request) => desk.request(request),
      onSteerable: (steer) => watcher.setSteer(steer),
      onProgress: (progress) => writer.progress(progress),
      onConversation: (conversationId) => {
        void writer.update({ conversationId }).catch(() => undefined);
      },
      onRaw: (line) => {
        // 기록이 실패해도 일은 계속한다.
        events = events.then(() => store.appendEvent(job.id, line)).catch(() => undefined);
      },
    });
  } catch (error) {
    outcome = {
      outcome: "failed",
      text: null,
      conversationId: null,
      refusals: [],
      error: `실행기에서 오류가 났습니다: ${error instanceof Error ? error.message : String(error)}. steer로 다시 시켜 보고, 반복되면 하루에게 알리세요.`,
    };
  }
  await watcher.stop();
  await watch.stop();
  desk.close();
  const latest = await writer.stop();
  await events;

  const final = finishTurn(latest, outcome, watcher.taken, desk.refusals);
  final.delivered = [...deliveredBefore, ...watcher.delivered];
  if (final.state === "cancelled") {
    // 중단보다 먼저 쌓인 지시도 함께 버린다. 중단 뒤에 온 지시는 다음 턴에서 돈다.
    const now = await store.inbox(job.id);
    const cancels = now.filter((e) => e.kind === "cancel").map((e) => e.name);
    const lastCancel = cancels.at(-1) ?? "";
    const dropped = now
      .filter((e) => e.kind === "prompt" && !final.taken.includes(e.name) && e.name < lastCancel)
      .map((e) => e.name);
    final.droppedInstructions = dropped.length;
    final.taken.push(...dropped, ...cancels);
  }
  final.updatedAt = new Date().toISOString();
  const turnMs = Date.parse(final.updatedAt) - Date.parse(startedAt);
  const finished = final.state === "done" || final.state === "failed" ? final.state : null;
  if (finished) final.notified = addEvent(final.notified, finished);
  if (final.state === "done") final.lastTurnMs = turnMs;
  await store.writeState(job.id, final);
  await store.archive(job.id, final.taken);
  await archiveAnswers(store, job.id, await store.inbox(job.id));
  if (finished) notices.send(finished, final);
  if (final.state === "done") {
    await recordDuration(store.home, {
      provider: job.provider,
      role: job.role ?? null,
      ms: turnMs,
      at: final.updatedAt,
    }).catch(() => undefined);
  }
  await notices.settle();
  return true;
}

function addEvent(
  list: JobNotice["event"][] | undefined,
  event: JobNotice["event"],
): JobNotice["event"][] {
  return [...new Set([...(list ?? []), event])];
}

/** 턴 하나의 알림. 보내는 동안 다음 일을 막지 않고, 턴이 끝날 때 모두 끝나기를 기다린다. */
class Notices {
  private readonly sending: Promise<void>[] = [];

  constructor(
    private readonly store: JobStore,
    private readonly job: JobRecord,
    private readonly notify: SendNotice | undefined,
  ) {}

  send(event: JobNotice["event"], state: JobStateFile): void {
    const { notify } = this;
    if (!notify) return;
    const at = new Date().toISOString();
    const started = Date.parse(state.turnStartedAt ?? at);
    const notice: JobNotice = {
      event,
      jobId: this.job.id,
      provider: this.job.provider,
      role: this.job.role ?? null,
      title: this.job.title,
      elapsedMs: Math.max(0, Date.parse(at) - started),
      error: event === "failed" ? state.error : null,
      lastActivityAt: state.progress.lastActivityAt,
      at,
    };
    this.sending.push(
      notify(notice)
        .catch((error: unknown) => [
          { channel: "notify", detail: error instanceof Error ? error.name : "error" },
        ])
        .then(async (failures) => {
          for (const { channel, detail } of failures) {
            const line = JSON.stringify({ notify_error: { at, channel, event, detail } });
            await this.store.appendEvent(this.job.id, line).catch(() => undefined);
          }
        }),
    );
  }

  async settle(): Promise<void> {
    await Promise.all(this.sending);
  }
}

function finishTurn(
  latest: JobStateFile,
  outcome: TurnOutcome,
  taken: readonly string[],
  refusals: TurnOutcome["refusals"],
): JobStateFile {
  const uncertain =
    outcome.outcome === "cancelled"
      ? []
      : taken.filter((name) => outcome.unconfirmed?.includes(name));
  return {
    ...latest,
    state: outcome.outcome,
    conversationId: outcome.conversationId ?? latest.conversationId,
    text:
      latest.text && outcome.text
        ? `${latest.text}\n\n---\n\n${outcome.text}`
        : latest.text || outcome.text,
    error: outcome.error,
    errors: outcome.error
      ? [...(latest.errors ?? []), { at: new Date().toISOString(), message: outcome.error }].slice(
          -KEPT_ERRORS,
        )
      : (latest.errors ?? []),
    refusals: [...latest.refusals, ...outcome.refusals, ...refusals],
    edited: [...new Set([...(latest.edited ?? []), ...(outcome.edited ?? [])])],
    approvals: [],
    uncertain,
    taken: taken.filter((name) => !uncertain.includes(name)),
  };
}

/** 시작 전에 온 중단 요청을 처리하고 돌릴 지시만 남긴다. */
async function applyCancels(
  store: JobStore,
  job: JobRecord,
  state: JobStateFile,
  entries: readonly InboxEntry[],
): Promise<string[]> {
  const cancels = entries.filter((e) => e.kind === "cancel").map((e) => e.name);
  const prompts = entries.filter((e) => e.kind === "prompt").map((e) => e.name);
  const lastCancel = cancels.at(-1);
  if (lastCancel === undefined) return prompts;
  const dropped = prompts.filter((name) => name < lastCancel);
  if (dropped.length > 0) {
    await store.writeState(job.id, {
      ...state,
      // 한 번도 돌지 않은 작업만 중단됨으로 바꾼다. 앞 턴이 끝났으면 그 결과를 남긴다.
      state: state.state === "running" ? "cancelled" : state.state,
      droppedInstructions: dropped.length,
      taken: [...dropped, ...cancels],
      updatedAt: new Date().toISOString(),
    });
  }
  await store.archive(job.id, [...dropped, ...cancels]);
  return prompts.filter((name) => name > lastCancel);
}

async function archiveAnswers(
  store: JobStore,
  jobId: string,
  entries: readonly InboxEntry[],
): Promise<void> {
  const answers = entries.filter((entry) => entry.kind === "answer").map((entry) => entry.name);
  if (answers.length) await store.archive(jobId, answers);
}
