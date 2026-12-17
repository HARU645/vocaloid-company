// 턴 하나 동안의 claude. 띄우고, 메시지를 읽고, 입력을 닫고, 자식까지 정리한다.

import { randomUUID } from "node:crypto";
import type { Options, Query } from "@anthropic-ai/claude-agent-sdk";
import { realTarget } from "../../../paths.js";
import type { Refusal } from "../../types.js";
import { type CliProcess, killTree, type LaunchCli, workerEnv } from "../cli-process.js";
import type { TurnInput, TurnOutcome } from "../driver.js";
import { buildOptions, parseEffort, turnPrompt } from "./options.js";
import { permissionHandlers } from "./permissions.js";
import { TurnEvents } from "./turn-events.js";
import { UserInput } from "./user-input.js";

export type QueryFn = (params: { prompt: UserInput; options: Options }) => Query;

export interface SessionOptions {
  exe: string;
  /** CLAUDE_CONFIG_DIR */
  home: string;
  launch: LaunchCli;
  /** 생략하면 SDK의 query. SDK가 커서 턴을 돌릴 때 불러온다 */
  query?: QueryFn;
}

/** 검사를 마친 입력을 받는다. 던지지 않고 실패는 failed로 돌려준다. */

export async function runSession(input: TurnInput, options: SessionOptions): Promise<TurnOutcome> {
  const { job, signal, grants } = input;
  const { home, exe, launch } = options;
  const prompt = new UserInput();
  const events = new TurnEvents();
  const ids = new Map<string, string>();
  const refusals: Refusal[] = [];
  let query: Query | undefined;
  let child: CliProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let killing: Promise<void> | undefined;
  let stopping = false;
  let failure = "";
  let stderr = "";

  function kill() {
    if (child) killing ??= killTree(child);
  }

  function stopSteering() {
    clearTimeout(timer);
    if (stopping) return;
    stopping = true;
    input.onSteerable(null);
  }

  function cancel() {
    stopSteering();
    // SDK의 close나 abort는 부모부터 끝내므로 트리를 정리할 수 없다.
    timer = setTimeout(kill, 3000);
    void query?.interrupt().catch(kill);
  }

  function schedule() {
    if (stopping) return;
    clearTimeout(timer);
    const ms = events.quietMs();
    if (ms === null) return;
    timer = setTimeout(() => {
      stopSteering();
      prompt.close();
      if (events.expiredShells) kill();
      else timer = setTimeout(kill, 5000);
    }, ms);
  }

  async function run() {
    const effort = parseEffort(job.thinking);
    if (!effort.ok) {
      failure = effort.reason;
      return;
    }
    if (signal.aborted) return;
    const start = options.query ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
    const conversation = {
      id: input.conversationId ?? randomUUID(),
      resume: input.conversationId !== null,
    };
    const configDir = await realTarget(home);
    const permissions = permissionHandlers(
      { cwd: job.cwd, configDir, conversationId: conversation.id, grants },
      (r) => refusals.push(r),
    );
    const env = workerEnv({
      CLAUDE_CONFIG_DIR: home,
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      DISABLE_AUTOUPDATER: "1",
    });
    const sdk = buildOptions({
      job,
      grants,
      conversation,
      exe,
      env,
      permissions,
      effort: effort.effort,
      spawn: ({ command, args, cwd, env }) => {
        child = launch({ exe: command, args, cwd: cwd ?? job.cwd, env });
        return child;
      },
    });
    sdk.stderr = (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    };
    if (signal.aborted) return;
    prompt.push(turnPrompt(input.prompt, grants));
    query = start({ prompt, options: sdk });
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    else
      input.onSteerable(async (instruction) => {
        if (stopping || signal.aborted) return false;
        const uuid = prompt.push(instruction.text);
        if (!uuid) return false;
        ids.set(uuid, instruction.id);
        events.sent(uuid);
        schedule();
        return true;
      });
    for await (const message of query) {
      input.onRaw(JSON.stringify(message));
      events.accept(message);
      if (message.type === "system" && message.subtype === "init")
        input.onConversation(message.session_id);
      input.onProgress(events.progress);
      schedule();
    }
  }

  try {
    await run();
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    signal.removeEventListener("abort", cancel);
    stopSteering();
    prompt.close();
    kill();
    await killing;
  }
  const result = events.finish([failure, stderr].filter(Boolean).join("\n"));
  return {
    outcome: signal.aborted ? "cancelled" : result.ok ? "done" : "failed",
    conversationId: events.conversationId ?? input.conversationId,
    text: !signal.aborted && result.ok ? result.text : null,
    error: !signal.aborted && !result.ok ? result.error : null,
    edited: [...events.edited],
    refusals,
    unconfirmed: events.unconfirmed().flatMap((uuid) => ids.get(uuid) ?? []),
  };
}
