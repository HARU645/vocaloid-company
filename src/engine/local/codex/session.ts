// 턴 하나 동안의 app-server. 띄우고, 잠그고, 돌리고, 자식까지 정리한다.
import {
  type CliProcess,
  killTree,
  killTreeWarning,
  type LaunchCli,
  workerEnv,
} from "../cli-process.js";
import type { LiveInstruction, TurnInput, TurnOutcome } from "../driver.js";
import { reviewApproval, toReply } from "./approvals.js";
import { lockdownMismatch, threadSettings } from "./lockdown.js";
import {
  modelList,
  type ThreadResponse,
  type TurnStartParams,
  threadResponse,
  turnStart,
} from "./protocol.js";
import { METHOD_NOT_FOUND, RpcClient, RpcError } from "./rpc.js";
import { TurnEvents } from "./turn-events.js";

export interface SessionOptions {
  exe: string;
  /** CODEX_HOME */
  home: string;
  launch: LaunchCli;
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
  let child: CliProcess | undefined;
  let warning: string | undefined;
  try {
    if (input.signal.aborted) return { ...result, outcome: "cancelled" };
    child = options.launch({
      exe: options.exe,
      args: ["app-server"],
      cwd: input.job.cwd,
      env: workerEnv({ CODEX_HOME: options.home }),
    });
    await runChild(child, input, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result.error =
      error instanceof StartupError
        ? message
        : /no rollout found/i.test(message)
          ? "Codex에 이전 대화 기록이 없습니다. 같은 일을 새로 맡기세요."
          : `Codex를 실행하지 못했습니다(${message}). 일꾼 설정과 CLI 설치 상태를 확인하세요.`;
  } finally {
    if (child) {
      // stdin을 먼저 닫으면 승인된 명령을 남긴 채 부모가 끝나 트리를 찾지 못한다.
      if (!(await killTree(child))) {
        warning = killTreeWarning(child.pid);
        child.unref();
      }
      child.stdin.end();
      child.stdout.destroy();
      child.stderr.destroy();
    }
  }
  if (input.signal.aborted)
    return { ...result, outcome: "cancelled", text: null, error: warning ?? null };
  if (warning) {
    const key = result.outcome === "done" ? "text" : "error";
    result[key] = [result[key], warning].filter(Boolean).join("\n");
  }
  return result;
}

async function runChild(child: CliProcess, input: TurnInput, result: TurnOutcome): Promise<void> {
  const { job, signal } = input;
  const unconfirmed = new Set<string>();
  let events: TurnEvents | undefined;
  let turnId: string | undefined;
  let stderr = "";
  let finish!: () => void;
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let drainTimer: NodeJS.Timeout | undefined;
  let interruptTimer: NodeJS.Timeout | undefined;

  const rpc = new RpcClient({
    input: child.stdout,
    output: child.stdin,
    onRaw: (line) => input.onRaw(line),
    onNotification,
    onRequest,
    onDisconnect: drain,
  });
  child.on("error", failed).once("exit", drain).once("close", finish);
  child.stderr.setEncoding("utf8").on("data", collect).on("error", failed);
  signal.addEventListener("abort", abort, { once: true });

  try {
    const thread = await openThread(rpc, input);
    const threadId = thread.thread.id;
    events = new TurnEvents(threadId);
    const params: TurnStartParams = {
      threadId,
      model: thread.model,
      input: textInput(input.prompt),
      ...(job.thinking ? { effort: job.thinking } : {}),
    };
    const start = await startup(rpc, "turn/start", params);
    turnId = turnStart.safeParse(start).data?.turn.id;
    if (!turnId)
      throw new StartupError("Codex가 턴 ID를 보내지 않았습니다. CLI 버전을 확인하세요.");
    result.conversationId = threadId;
    input.onConversation(threadId);
    input.onSteerable(liveSteer);
    await completed;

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
  } finally {
    clearTimeout(drainTimer);
    clearTimeout(interruptTimer);
    signal.removeEventListener("abort", abort);
    child.off("exit", drain).off("close", finish);
    child.off("error", failed).on("error", ignoreLateError);
    child.stderr.off("data", collect).off("error", failed).on("error", ignoreLateError);
    rpc.close(new Error("Codex 세션이 끝났습니다."));
    if (turnId) input.onSteerable(null);
    result.unconfirmed = [...unconfirmed];
    result.edited = [...(events?.edited ?? [])];
    if (stderr) input.onRaw(JSON.stringify({ event: "stderr", text: stderr }));
  }

  function onNotification(method: string, params: unknown) {
    if (!events) return;
    const previous = events.progress;
    events.accept(method, params);
    if (previous !== events.progress) input.onProgress(events.progress);
    if (events.completed) finish();
  }

  async function onRequest(method: string, params: unknown) {
    const request = reviewApproval(method, params, (id) => events?.filesOf(id) ?? []);
    if (!request)
      throw new RpcError(METHOD_NOT_FOUND, `지원하지 않는 Codex 요청입니다(${method}).`);
    if ("target" in request) {
      result.refusals.push(request);
      return { decision: "decline" };
    }
    const decision = await input.requestApproval(request);
    if (signal.aborted) return toReply({ decision: "aborted" });
    if (decision.decision === "deny" && decision.reason) {
      // decline이 먼저 전송되도록 다음 이벤트 루프에서 보낸다.
      setImmediate(() => {
        if (!signal.aborted)
          void steer(`[승인 거절] 이유: ${decision.reason}`).catch(() => undefined);
      });
    }
    return toReply(decision);
  }

  function steer(text: string) {
    return rpc.request("turn/steer", {
      threadId: events?.threadId,
      expectedTurnId: turnId,
      input: textInput(text),
    });
  }

  async function liveSteer({ id, text }: LiveInstruction) {
    if (events?.completed || signal.aborted) return false;
    // 시간 초과 뒤에도 성공 응답이 오면 재전송 목록에서 뺀다.
    unconfirmed.add(id);
    const sent = steer(text).then(() => {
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
  }

  function abort() {
    if (!turnId) {
      failed(new Error("Codex 시작을 중단했습니다."));
      return;
    }
    // desk.close()로 풀린 승인 요청의 cancel을 먼저 쓴다.
    setImmediate(() => {
      void rpc
        .request("turn/interrupt", { threadId: events?.threadId, turnId })
        .catch(() => undefined);
    });
    interruptTimer = setTimeout(finish, 3000);
  }

  function drain() {
    // 자식이 stdout을 물고 있으면 exit 뒤에도 close가 오지 않는다.
    drainTimer ??= setTimeout(() => failed(new Error("Codex와의 연결이 끊겼습니다.")), 1000);
  }

  function failed(error: Error) {
    rpc.close(error);
    finish();
  }

  function collect(chunk: string) {
    stderr = (stderr + chunk).slice(-4000);
  }
}

const ignoreLateError = () => undefined;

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
  let model = job.model;
  if (model === null) {
    const models = modelList.safeParse(await startup(rpc, "model/list", {})).data;
    model = models?.data.find((m) => m.isDefault)?.model ?? null;
  }
  if (!model)
    throw new StartupError("Codex 기본 모델을 찾지 못했습니다. 모델 이름을 지정해 다시 맡기세요.");
  const settings = threadSettings(job, model, grants);
  const response =
    conversationId === null
      ? await startup(rpc, "thread/start", settings)
      : await startup(rpc, "thread/resume", {
          ...settings,
          threadId: conversationId,
        });
  const thread = threadResponse.safeParse(response).data;
  if (!thread)
    throw new StartupError("Codex 대화 설정 응답을 확인할 수 없습니다. CLI 버전을 확인하세요.");
  const reason = lockdownMismatch(settings, thread);
  if (reason) throw new StartupError(reason);
  return thread;
}

function startup(rpc: RpcClient, method: string, params: unknown): Promise<unknown> {
  return within(rpc.request(method, params), 60_000, () => {
    throw new StartupError(`Codex가 ${method}에 60초 동안 응답하지 않았습니다. 다시 시도하세요.`);
  });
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
