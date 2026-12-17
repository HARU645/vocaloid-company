// 유튜브 영상 분석 일꾼. CLI 대신 Gemini Interactions API를 부른다. 셸, 파일, 웹 읽기 도구가 없다.
import type { Grants, ModeCheck, TokenUsage } from "../../types.js";
import type { TurnInput, TurnOutcome, WorkerDriver } from "../driver.js";
import { findApiKey, keyPlaceHint, missingKeyReason } from "./api-key.js";
import { InteractionsClient, type Sleep, sleepUnlessAborted } from "./client.js";
import {
  buildBody,
  DEFAULT_MODEL,
  errorMessages,
  type Interaction,
  isBusy,
  MAX_VIDEOS,
  outputText,
  readUsage,
  THINKING_LEVELS,
  usageLine,
} from "./protocol.js";
import { findYoutubeVideos } from "./videos.js";

export const GEMINI_API_PROVIDER = "gemini-api";
/** 권한 모드는 하나뿐이다. 도구가 없어서 열어 줄 것이 없다. */
export const API_MODE = "api";
const POLL_MS = 5_000;

export interface GeminiApiOptions {
  fetch?: typeof fetch;
  sleep?: Sleep;
  env?: NodeJS.ProcessEnv;
}

export class GeminiApiDriver implements WorkerDriver {
  readonly provider = GEMINI_API_PROVIDER;
  readonly liveSteer = false;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: Sleep;
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly companyHome: string,
    options: GeminiApiOptions = {},
  ) {
    this.fetchFn = options.fetch ?? fetch;
    this.sleep = options.sleep ?? sleepUnlessAborted;
    this.env = options.env ?? process.env;
  }

  usageReader(): (line: string) => TokenUsage | null {
    return readUsage;
  }

  async check(): Promise<{ ok: true; version: string } | { ok: false; reason: string }> {
    return (await findApiKey(this.companyHome, this.env)) === null
      ? { ok: false, reason: missingKeyReason(this.companyHome) }
      : { ok: true, version: "v1beta" };
  }

  checkMode(mode?: string): ModeCheck {
    if (mode === undefined || mode === API_MODE) return { ok: true, mode: API_MODE };
    return {
      ok: false,
      reason: `gemini-api의 권한 모드는 "${API_MODE}" 하나인데 "${mode}"를 받았습니다. mode를 빼고 다시 맡기세요.`,
    };
  }

  /** 작업 폴더를 읽거나 쓰지 않는다. */
  async checkWorkspace(_cwd: string): Promise<string | null> {
    return null;
  }

  async checkGrants(grants: Grants): Promise<string | null> {
    if (grants.folders.length === 0 && grants.domains.length === 0) return null;
    return "gemini-api 일꾼은 파일과 웹을 쓰지 않아 폴더나 도메인을 열 수 없습니다. 유튜브 주소는 prompt에 적고, 파일이나 웹이 필요한 일은 다른 공급자에게 맡기세요.";
  }

  async runTurn(input: TurnInput): Promise<TurnOutcome> {
    const { job, signal } = input;
    let conversationId = input.conversationId;
    const end = (outcome: TurnOutcome["outcome"], text: string | null, error: string | null) => ({
      outcome,
      conversationId,
      text,
      error,
      refusals: [],
    });

    const videos = findYoutubeVideos(input.prompt);
    if (videos.length > MAX_VIDEOS)
      return end(
        "failed",
        null,
        `유튜브 영상이 ${videos.length}개라 한 번에 보낼 수 있는 ${MAX_VIDEOS}개를 넘었습니다. ${MAX_VIDEOS}개 이하로 나눠 맡기세요.`,
      );
    const thinking = job.thinking;
    if (thinking !== null && !(THINKING_LEVELS as readonly string[]).includes(thinking))
      return end(
        "failed",
        null,
        `gemini-api의 thinking은 ${THINKING_LEVELS.join(", ")} 중 하나인데 "${thinking}"를 받았습니다. 값을 고치거나 빼고 다시 맡기세요.`,
      );
    const key = await findApiKey(this.companyHome, this.env);
    if (key === null) return end("failed", null, missingKeyReason(this.companyHome));
    if (signal.aborted) return end("cancelled", null, null);

    const client = new InteractionsClient(
      key,
      this.fetchFn,
      this.sleep,
      keyPlaceHint(this.companyHome),
    );
    const report = (interaction: Interaction) => {
      const line = usageLine(interaction);
      if (line !== null) input.onRaw(line);
    };
    const touch = () =>
      input.onProgress({
        lastTool: "gemini-api",
        toolCalls: 0,
        lastActivityAt: new Date().toISOString(),
      });

    let interaction: Interaction;
    try {
      interaction = await client.create(
        buildBody({
          model: job.model ?? DEFAULT_MODEL,
          prompt: input.prompt,
          videos,
          previousId: input.conversationId,
          systemPrompt: job.systemPrompt,
          thinking,
        }),
      );
      touch();
      const id = interaction.id;
      if (typeof id !== "string" || id === "")
        return end(
          "failed",
          null,
          "Gemini API가 작업 ID 없이 답했습니다. steer로 다시 시키고, 반복되면 하루에게 알리세요.",
        );
      conversationId = id;
      input.onConversation(id);
      while (interaction.status === "in_progress") {
        await this.sleep(POLL_MS, signal);
        if (signal.aborted) {
          await client.cancel(id);
          return end("cancelled", null, null);
        }
        interaction = await client.get(id, signal);
        touch();
      }
    } catch (error) {
      if (signal.aborted) return end("cancelled", null, null);
      return end("failed", null, error instanceof Error ? error.message : String(error));
    }

    report(interaction);
    const said = errorMessages(interaction);
    if (interaction.status !== "completed")
      return end(
        "failed",
        null,
        `Gemini API 작업이 ${interaction.status ?? "알 수 없는 상태"}로 끝났습니다.${said ? ` API 메시지: ${said}` : ""} ${
          isBusy(interaction)
            ? "모델이 붐비는 것이니 잠시 뒤 steer로 다시 시키거나 다른 model로 맡기세요."
            : "영상 주소가 맞고 공개 영상인지 확인한 뒤 steer로 다시 시키세요."
        }`,
      );
    const text = outputText(interaction);
    if (text === "")
      return end(
        "failed",
        null,
        `Gemini API가 답을 비워 보냈습니다.${said ? ` API 메시지: ${said}` : ""} steer로 다시 물어보세요.`,
      );
    return end("done", text, null);
  }
}
