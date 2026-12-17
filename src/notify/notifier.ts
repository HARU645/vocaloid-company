// 알림 보내기. 설정을 보낼 때마다 새로 읽고, 켜진 채널에 함께 보내고, 실패는 돌려주기만 한다.
import type { JobNotice } from "../engine/types.js";
import { readNotifyConfig } from "./config.js";
import { sendDiscord } from "./discord.js";
import { formatNotice } from "./message.js";
import { type RunPowerShell, showToast } from "./toast.js";

export interface NotifyFailure {
  channel: "config" | "discord" | "toast";
  detail: string;
}

export type Notify = (notice: JobNotice) => Promise<NotifyFailure[]>;

export interface NotifierOptions {
  fetch?: typeof fetch;
  runPowerShell?: RunPowerShell;
  platform?: NodeJS.Platform;
}

export function createNotifier(home: string, options: NotifierOptions = {}): Notify {
  const platform = options.platform ?? process.platform;
  return async (notice) => {
    const read = await readNotifyConfig(home);
    if (read.kind === "missing") return [];
    if (read.kind === "invalid") return [{ channel: "config", detail: read.reason }];
    const { config } = read;
    if (!config.events.has(notice.event)) return [];
    const finished = notice.event === "done" || notice.event === "failed";
    if (finished && notice.elapsedMs < config.quietUnderMs) return [];

    const text = formatNotice(notice);
    const sends: Promise<NotifyFailure | null>[] = [];
    if (config.discordWebhookUrl) {
      const url = config.discordWebhookUrl;
      sends.push(
        sendDiscord(url, text, options.fetch).then((detail) =>
          detail === null ? null : { channel: "discord", detail },
        ),
      );
    }
    if (config.toast && platform === "win32") {
      sends.push(
        showToast(text, options.runPowerShell).then((detail) =>
          detail === null ? null : { channel: "toast", detail },
        ),
      );
    }
    return (await Promise.all(sends)).filter((failure) => failure !== null);
  };
}
