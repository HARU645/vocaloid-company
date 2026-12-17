// 유튜브 영상 분석 일꾼. CLI 대신 Gemini Interactions API를 부른다. 셸, 파일, 웹 읽기 도구가 없다.
import type { Grants, ModeCheck, TokenUsage } from "../../types.js";
import type { TurnInput, TurnOutcome, WorkerDriver } from "../driver.js";
import { findApiKey, keyPlaceHint, missingKeyReason } from "./api-key.js";
import { InteractionsClient, type Sleep, sleepUnlessAborted } from "./client.js";
import { Cooldown, modelLockName } from "./pacing.js";
import { PendingRequests } from "./pending.js";
import { buildBody, DEFAULT_MODEL, MAX_VIDEOS, readUsage, THINKING_LEVELS } from "./protocol.js";
import { GeminiTurn, type TurnClock } from "./turn.js";
import { findYoutubeVideos } from "./videos.js";

export const GEMINI_API_PROVIDER = "gemini-api";
/** 권한 모드는 하나뿐이다. 도구가 없어서 열어 줄 것이 없다. */
export const API_MODE = "api";

export interface GeminiApiOptions {
  fetch?: typeof fetch;
  sleep?: Sleep;
  env?: NodeJS.ProcessEnv;
  /** 폴링 간격, 45분 상한, 한도 대기 시각에 쓰는 시계 */
  now?: () => number;
  /** 재시도 간격의 ±20%에 쓰는 0 이상 1 미만의 값 */
  random?: () => number;
}

export class GeminiApiDriver implements WorkerDriver {
  readonly provider = GEMINI_API_PROVIDER;
  readonly liveSteer = false;
  /** interaction을 만들 때와 끝날 때만 활동으로 친다. 20분이면 interaction 하나가 20분째 도는 것이다 */
  readonly stallAfterMs = 20 * 60_000;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: Sleep;
  private readonly env: NodeJS.ProcessEnv;
  private readonly clock: TurnClock;
  private readonly pending: PendingRequests;

  constructor(
    private readonly companyHome: string,
    options: GeminiApiOptions = {},
  ) {
    this.fetchFn = options.fetch ?? fetch;
    this.sleep = options.sleep ?? sleepUnlessAborted;
    this.env = options.env ?? process.env;
    this.clock = {
      sleep: this.sleep,
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
    };
    this.pending = new PendingRequests(companyHome);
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
    const end = (outcome: TurnOutcome["outcome"], error: string | null): TurnOutcome => ({
      outcome,
      conversationId: input.conversationId,
      text: null,
      error,
      refusals: [],
    });

    // 앞 턴이 답을 받지 못했으면 그 요청(영상 포함)을 새 지시와 함께 다시 보낸다.
    const unanswered = await this.pending.read(job.id);
    const prompt = unanswered === null ? input.prompt : `${unanswered}\n\n${input.prompt}`;
    const videos = findYoutubeVideos(prompt);
    if (videos.length > MAX_VIDEOS)
      return end(
        "failed",
        `유튜브 영상이 ${videos.length}개라 한 번에 보낼 수 있는 ${MAX_VIDEOS}개를 넘었습니다. ${MAX_VIDEOS}개 이하로 나눠 맡기세요.`,
      );
    const thinking = job.thinking;
    if (thinking !== null && !(THINKING_LEVELS as readonly string[]).includes(thinking))
      return end(
        "failed",
        `gemini-api의 thinking은 ${THINKING_LEVELS.join(", ")} 중 하나인데 "${thinking}"를 받았습니다. 값을 고치거나 빼고 다시 맡기세요.`,
      );
    const key = await findApiKey(this.companyHome, this.env);
    if (key === null) return end("failed", missingKeyReason(this.companyHome));
    if (signal.aborted) return end("cancelled", null);

    const model = job.model ?? DEFAULT_MODEL;
    await this.pending.save(job.id, prompt);
    const outcome = await new GeminiTurn({
      input,
      model,
      body: buildBody({
        model,
        prompt,
        videos,
        previousId: input.conversationId,
        systemPrompt: job.systemPrompt,
        thinking,
      }),
      lockName: modelLockName(this.companyHome, model),
      cooldown: new Cooldown(this.companyHome, model),
      keyHint: keyPlaceHint(this.companyHome),
      clock: this.clock,
      client: (onStatus) => new InteractionsClient(key, this.fetchFn, this.sleep, onStatus),
    }).run();
    // 완료된 interaction이 받았거나, 중단으로 지휘자가 거둔 요청은 다음 턴에 되살리지 않는다.
    const answered = outcome.conversationId !== input.conversationId;
    if (outcome.outcome !== "failed" || answered) await this.pending.clear(job.id);
    return outcome;
  }
}
