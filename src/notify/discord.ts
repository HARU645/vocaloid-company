// Discord 웹훅으로 보낸다. 주소는 비밀이라 실패 이유에 넣지 않는다.
import type { NoticeText } from "./message.js";

export const SEND_TIMEOUT_MS = 10_000;

/** 성공하면 null, 실패하면 주소가 없는 짧은 이유. 다시 보내지 않는다. */
export async function sendDiscord(
  url: string,
  text: NoticeText,
  fetchFn: typeof fetch = fetch,
  timeoutMs = SEND_TIMEOUT_MS,
): Promise<string | null> {
  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: `**${text.title}**\n${text.body}`,
        username: "Vocaloid Company",
        // 제목에 @everyone 같은 글이 들어가도 아무도 부르지 않는다.
        allowed_mentions: { parse: [] },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok ? null : `HTTP ${response.status}`;
  } catch (error) {
    return error instanceof Error ? error.name : "error";
  }
}
