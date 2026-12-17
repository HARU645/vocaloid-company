// 실행기. 작업 하나의 잠금을 잡고, 쌓인 지시를 턴으로 돌리고, 결과를 state.json에 남긴다.
import { mergeGrants } from "../grants.js";
import type { Grants } from "../types.js";
import type { WorkerDriver } from "./driver.js";
import type { InboxEntry, JobRecord, JobStateFile, JobStore } from "./job-store.js";
import { acquireLock } from "./lock.js";

export const INTERRUPTED_MESSAGE =
  "PC가 꺼졌거나 실행기가 멈췄습니다. 작업 폴더의 변경을 확인한 뒤 steer로 이어서 시키세요.";

const POLL_MS = 300;
const PROGRESS_WRITE_MS = 1000;

export interface RunnerOptions {
  /** inbox를 들여다보는 간격 */
  pollMs?: number;
  /** 승인 요청에 답이 없을 때 거절하기까지의 시간. 생략하면 1시간 */
  approvalTimeoutMs?: number;
}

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
      while (await runNextTurn(store, job, drivers, options)) {
        // 쌓인 지시가 없어질 때까지 돈다.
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
): Promise<boolean> {
  const previous = (await store.readState(job.id)) ?? initialState(job);
  const prompts = await applyCancels(store, job, previous, await store.inbox(job.id));
  if (prompts.length === 0) return false;

  const texts = await Promise.all(prompts.map((name) => store.readPrompt(job.id, name)));
  const added = await Promise.all(prompts.map((name) => store.readGrants(job.id, name)));
  const state: JobStateFile = {
    ...initialState(job),
    conversationId: previous.conversationId,
    grants: added.reduce<Grants>((all, g) => (g ? mergeGrants(all, g) : all), previous.grants),
    edited: previous.edited ?? [],
    taken: prompts,
  };
  await store.writeState(job.id, state);

  const controller = new AbortController();
  const watcher = watchCancel(store, job.id, prompts, controller, options.pollMs);
  const progress = progressWriter(store, job.id, state);
  let events: Promise<void> = Promise.resolve();
  let final: JobStateFile;
  try {
    const driver = drivers.find((d) => d.provider === job.provider);
    if (!driver) throw new Error(`공급자 "${job.provider}"의 드라이버가 없습니다`);
    const outcome = await driver.runTurn({
      job,
      prompt: texts.join("\n\n"),
      conversationId: state.conversationId,
      grants: state.grants,
      signal: controller.signal,
      // 승인과 도는 중 지시는 ApprovalDesk와 InboxWatcher를 연결하면 열린다(docs/m9-spec.md 4절).
      requestApproval: () => {
        throw new Error("구현되지 않음: 승인 요청");
      },
      onSteerable: () => undefined,
      onProgress: progress.push,
      onConversation: (id) => {
        state.conversationId = id;
        progress.save();
      },
      onRaw: (line) => {
        // 기록이 실패해도 일은 계속한다.
        events = events.then(() => store.appendEvent(job.id, line)).catch(() => undefined);
      },
    });
    final = {
      ...state,
      state: outcome.outcome,
      conversationId: outcome.conversationId ?? state.conversationId,
      text: outcome.text,
      error: outcome.error,
      refusals: outcome.refusals,
      edited: [...new Set([...(state.edited ?? []), ...(outcome.edited ?? [])])],
    };
  } catch (error) {
    final = {
      ...state,
      state: "failed",
      error: `실행기에서 오류가 났습니다: ${error instanceof Error ? error.message : String(error)}. steer로 다시 시켜 보고, 반복되면 하루에게 알리세요.`,
    };
  }
  watcher.stop();
  // 진행 상황의 남은 쓰기가 최종 상태를 덮지 않게 기다린다.
  final.progress = await progress.stop();
  await events;
  if (final.state === "cancelled") {
    // 중단보다 먼저 쌓인 지시도 함께 버린다. 중단 뒤에 온 지시는 다음 턴에서 돈다.
    const now = await store.inbox(job.id);
    const cancels = now.filter((e) => e.kind === "cancel").map((e) => e.name);
    const lastCancel = cancels.at(-1) ?? "";
    const dropped = now
      .filter((e) => e.kind === "prompt" && !prompts.includes(e.name) && e.name < lastCancel)
      .map((e) => e.name);
    final.droppedInstructions = dropped.length;
    final.taken = [...prompts, ...dropped, ...cancels];
  }
  final.updatedAt = new Date().toISOString();
  await store.writeState(job.id, final);
  await store.archive(job.id, final.taken);
  return true;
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

function watchCancel(
  store: JobStore,
  jobId: string,
  taken: readonly string[],
  controller: AbortController,
  pollMs = POLL_MS,
): { stop(): void } {
  const newest = taken.at(-1) ?? "";
  const timer = setInterval(() => {
    store
      .inbox(jobId)
      .then((entries) => {
        if (entries.some((e) => e.kind === "cancel" && e.name > newest)) controller.abort();
      })
      .catch(() => undefined);
  }, pollMs);
  return { stop: () => clearInterval(timer) };
}

/** 진행 상황은 자주 바뀌므로 모아서 쓴다. */
function progressWriter(store: JobStore, jobId: string, state: JobStateFile) {
  let latest = state.progress;
  let writing: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | null = null;
  const flush = () => {
    timer = null;
    const snapshot = { ...state, progress: latest, updatedAt: new Date().toISOString() };
    writing = writing.then(() => store.writeState(jobId, snapshot)).catch(() => undefined);
  };
  return {
    push: (progress: JobStateFile["progress"]) => {
      latest = progress;
      timer ??= setTimeout(flush, PROGRESS_WRITE_MS);
    },
    save: () => {
      if (timer) clearTimeout(timer);
      flush();
    },
    stop: async () => {
      if (timer) clearTimeout(timer);
      await writing;
      return latest;
    },
  };
}
