// 턴 하나 동안의 app-server. 띄우고, 잠그고, 돌리고, 자식까지 정리한다.
import { setImmediate as nextLoop } from "node:timers/promises";
import { type CliProcess, killTree, type LaunchCli, workerEnv } from "../cli-process.js";
import type { SteerTurn, TurnInput, TurnOutcome } from "../driver.js";
import { toApprovalRequest, toReply } from "./approvals.js";
import { lockdownMismatch, threadSettings } from "./lockdown.js";
import type { ModelList, ThreadResponse, TurnStartParams } from "./protocol.js";
import { METHOD_NOT_FOUND, RpcClient, RpcError } from "./rpc.js";
import { TurnEvents } from "./turn-events.js";

export interface SessionOptions {
  exe: string;
  /** CODEX_HOME */
  home: string;
  launch: LaunchCli;
}

async function within<T>(promise: Promise<T>, ms: number, timeout: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    return await Promise.race([promise, expired.then(timeout)]);
  } finally {
    clearTimeout(timer);
  }
}

function textInput(text: string): TurnStartParams["input"] {
  return [{ type: "text", text, text_elements: [] }];
}

class StartupError extends Error {}

async function openThread(rpc: RpcClient, input: TurnInput): Promise<ThreadResponse> {
  const { job, conversationId, grants } = input;
  await startup(rpc, "initialize", {
    clientInfo: { name: "vocaloid_company", title: "vocaloid-company", version: "0.9.0" },
    capabilities: { experimentalApi: false },
  });
  rpc.notify("initialized");
  const model =
    job.model ??
    (await startup<ModelList>(rpc, "model/list", {})).data.find((m) => m.isDefault)?.model;
  if (!model)
    throw new StartupError("Codex 기본 모델을 찾지 못했습니다. 모델 이름을 지정해 다시 맡기세요.");
  const settings = threadSettings(job, model, grants);
  const thread =
    conversationId === null
      ? await startup<ThreadResponse>(rpc, "thread/start", settings)
      : await startup<ThreadResponse>(rpc, "thread/resume", {
          ...settings,
          threadId: conversationId,
        });
  const reason = lockdownMismatch(settings, thread);
  if (reason) throw new StartupError(reason);
  if (!thread.thread?.id)
    throw new StartupError("Codex가 대화 ID를 보내지 않았습니다. CLI 버전을 확인하세요.");
  return thread;
}

function startup<T>(rpc: RpcClient, method: string, params: unknown): Promise<T> {
  return within(rpc.request<T>(method, params), 60_000, () => {
    throw new StartupError(`Codex가 ${method}에 60초 동안 응답하지 않았습니다. 다시 시도하세요.`);
  });
}

function steer(rpc: RpcClient, threadId: string, expectedTurnId: string, text: string) {
  return rpc.request("turn/steer", { threadId, expectedTurnId, input: textInput(text) });
}

function liveSteer(
  rpc: RpcClient,
  events: TurnEvents,
  turnId: string,
  unconfirmed: Set<string>,
  signal: AbortSignal,
): SteerTurn {
  return async ({ id, text }) => {
    if (events.completed || signal.aborted) return false;
    // 시간 초과 뒤에도 응답은 도착할 수 있다. 성공이 확인될 때만 재전송 목록에서 뺀다.
    unconfirmed.add(id);
    const sent = steer(rpc, events.threadId, turnId, text).then(() => {
      unconfirmed.delete(id);
      return true;
    });
    try {
      return await within(sent, 5000, () => true);
    } catch (error) {
      if (!(error instanceof RpcError)) return true;
      unconfirmed.delete(id);
      return false;
    }
  };
}

/** 검사를 마친 입력을 받는다. 던지지 않고 실패는 failed로 돌려준다. */
export async function runSession(input: TurnInput, options: SessionOptions): Promise<TurnOutcome> {
  const result: TurnOutcome = {
    outcome: "failed",
    conversationId: input.conversationId,
    text: null,
    error: null,
    refusals: [],
  };
  try {
    if (!input.signal.aborted) {
      const child = options.launch({
        exe: options.exe,
        args: ["app-server"],
        cwd: input.job.cwd,
        env: workerEnv({ CODEX_HOME: options.home }),
      });
      await runChild(child, input, result);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result.error =
      error instanceof StartupError
        ? message
        : /no rollout found/i.test(message)
          ? "Codex에 이전 대화 기록이 없습니다. 같은 일을 새로 맡기세요."
          : `Codex를 실행하지 못했습니다(${message}). 일꾼 설정과 CLI 설치 상태를 확인하세요.`;
  }
  if (input.signal.aborted) return { ...result, outcome: "cancelled", error: null, text: null };
  return result;
}

function completionSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function watchChild(
  child: CliProcess,
  signal: AbortSignal,
  rpc: RpcClient,
  started: () => boolean,
) {
  let stderr = "";
  const { promise: completed, resolve: finished } = completionSignal();
  const { promise: cancelled, resolve: cancel } = completionSignal();
  const { promise: exited, resolve: closed } = completionSignal();
  const abort = () => {
    if (!started()) rpc.close(new Error("Codex 시작을 중단했습니다."));
    cancel();
  };
  const failed = (error: Error) => {
    rpc.close(error);
    finished();
  };
  const collect = (chunk: string) => {
    if (stderr.length < 4000) stderr += chunk.slice(0, 4000 - stderr.length);
  };
  child.on("error", failed);
  child.once("close", closed);
  child.stdout.on("end", finished).on("close", finished).on("error", failed);
  child.stdin.on("error", failed);
  child.stderr.setEncoding("utf8").on("data", collect).on("error", failed);
  signal.addEventListener("abort", abort, { once: true });

  async function close() {
    try {
      if (signal.aborted) {
        // stdin을 닫으면 부모가 먼저 나가 자식 프로세스를 찾지 못할 수 있다.
        await killTree(child);
      } else {
        child.stdin.end();
        const stopped = await within(
          Promise.race([exited.then(() => true), cancelled.then(() => false)]),
          2000,
          () => false,
        );
        if (!stopped) await killTree(child);
      }
    } finally {
      rpc.close(new Error("Codex 세션이 끝났습니다."));
      signal.removeEventListener("abort", abort);
      child.off("error", failed).off("close", closed);
      child.stdout.off("end", finished).off("close", finished).off("error", failed);
      child.stdin.off("error", failed);
      child.stderr.off("data", collect).off("error", failed);
    }
    return stderr;
  }
  return { completed, finished, cancelled, close };
}

async function runChild(child: CliProcess, input: TurnInput, result: TurnOutcome): Promise<void> {
  const { signal, job } = input;
  const unconfirmed = new Set<string>();
  let events: TurnEvents | undefined;
  let turnId: string | undefined;
  const rpc = new RpcClient({
    input: child.stdout,
    output: child.stdin,
    onRaw: (line) => input.onRaw(line),
    onNotification(method, params) {
      if (!events) return;
      const previous = events.progress;
      events.accept(method, params);
      if (previous !== events.progress) input.onProgress(events.progress);
      if (events.completed) watch.finished();
    },
    async onRequest(method, params) {
      const request = toApprovalRequest(method, params, (id) => events?.filesOf(id) ?? []);
      if (!request)
        throw new RpcError(METHOD_NOT_FOUND, `지원하지 않는 Codex 요청입니다(${method}).`);
      if (signal.aborted) return toReply({ decision: "aborted" });
      const decision = await input.requestApproval(request);
      if (signal.aborted) return toReply({ decision: "aborted" });
      if (decision.decision === "deny" && decision.reason) {
        const reason = decision.reason;
        // RpcClient가 먼저 decline을 쓰도록 다음 이벤트 루프에서 보낸다.
        void nextLoop()
          .then(() => {
            if (events && turnId && !signal.aborted) {
              return steer(rpc, events.threadId, turnId, `[승인 거절] 이유: ${reason}`);
            }
          })
          .catch(() => undefined);
      }
      return toReply(decision);
    },
  });

  const watch = watchChild(child, signal, rpc, () => !!turnId);
  let stderr = "";
  try {
    if (signal.aborted) return;
    const thread = await openThread(rpc, input);
    const threadId = thread.thread.id;
    events = new TurnEvents(threadId);
    const params: TurnStartParams = {
      threadId,
      model: thread.model,
      input: textInput(input.prompt),
      ...(job.thinking ? { effort: job.thinking } : {}),
    };
    const start = await startup<{ turn: { id: string } }>(rpc, "turn/start", params);
    turnId = start.turn?.id;
    if (!turnId)
      throw new StartupError("Codex가 턴 ID를 보내지 않았습니다. CLI 버전을 확인하세요.");
    result.conversationId = threadId;
    input.onConversation(threadId);
    input.onSteerable(liveSteer(rpc, events, turnId, unconfirmed, signal));
    await Promise.race([watch.completed, watch.cancelled]);
    if (signal.aborted) {
      // desk.close()로 풀린 승인 요청의 cancel을 먼저 쓴다.
      await nextLoop();
      void rpc.request("turn/interrupt", { threadId, turnId }).catch(() => undefined);
      await within(watch.completed, 3000, () => undefined);
    }
  } finally {
    try {
      if (turnId) input.onSteerable(null);
    } finally {
      stderr = await watch.close();
    }
    result.unconfirmed = [...unconfirmed];
    result.edited = [...(events?.edited ?? [])];
    if (stderr) input.onRaw(JSON.stringify({ event: "stderr", text: stderr }));
  }
  const final = events.finish(stderr);
  if (final.state === "done") {
    result.outcome = "done";
    result.text = final.text;
  } else {
    result.error =
      final.state === "failed"
        ? final.error
        : "요청하지 않은 중단으로 Codex가 멈췄습니다. steer로 이어서 시키세요.";
  }
}
