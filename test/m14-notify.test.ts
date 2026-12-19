// M14 명세(docs/m14-spec.md) 기반 테스트: 알림 설정, 메시지, Discord, 토스트, 보내기.
// 명세를 보고 썼다. 네트워크와 PowerShell은 가짜를 끼운다.
import { writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { JobNotice } from "../src/engine/types.js";
import { notifyConfigPath, readNotifyConfig } from "../src/notify/config.js";
import { sendDiscord } from "../src/notify/discord.js";
import { formatDuration, formatNotice } from "../src/notify/message.js";
import { createNotifier } from "../src/notify/notifier.js";
import { showToast } from "../src/notify/toast.js";
import { temporaryDir } from "./m2-fixtures.js";

const SECRET = "123456789012345678/SECRET-TOKEN-abcdefXYZ";
const WEBHOOK = `https://discord.com/api/webhooks/${SECRET}`;
const AT = "2026-12-17T13:30:00.000Z";
const MIN = 60_000;

function notice(patch: Partial<JobNotice> = {}): JobNotice {
  return {
    event: "done",
    jobId: "vc-00000000-0000-4000-8000-0000000000a1",
    provider: "codex",
    role: null,
    title: null,
    elapsedMs: 5 * MIN,
    error: null,
    lastActivityAt: null,
    at: AT,
    ...patch,
  };
}

async function homeWith(config: unknown): Promise<string> {
  const home = await temporaryDir();
  await writeFile(
    notifyConfigPath(home),
    typeof config === "string" ? config : JSON.stringify(config),
  );
  return home;
}

type FetchCall = { url: string; init: RequestInit };

function fakeFetch(status = 204) {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(null, { status });
  });
  return { fn: fn as unknown as typeof fetch, calls, mock: fn };
}

describe("readNotifyConfig", () => {
  it("puts notify.json directly under the company home", () => {
    expect(notifyConfigPath("/x/home").replace(/\\/g, "/")).toBe("/x/home/notify.json");
  });

  it("reports missing when the file does not exist", async () => {
    expect(await readNotifyConfig(await temporaryDir())).toEqual({ kind: "missing" });
  });

  it("reports broken JSON as invalid", async () => {
    const read = await readNotifyConfig(await homeWith("{ not json"));
    expect(read.kind).toBe("invalid");
  });

  it.each([
    "https://evil.example.com/api/webhooks/",
    "http://discord.com/api/webhooks/",
    "https://discord.com.evil.example/api/webhooks/",
    "https://discord.com/api/other/",
  ])("rejects a webhook URL starting with %s and never echoes the URL", async (prefix) => {
    const url = `${prefix}${SECRET}`;
    const read = await readNotifyConfig(await homeWith({ discord_webhook_url: url }));
    expect(read.kind).toBe("invalid");
    const reason = read.kind === "invalid" ? read.reason : "";
    expect(reason).not.toContain(SECRET);
    expect(reason).not.toContain("SECRET-TOKEN");
    expect(reason).not.toContain(url);
  });

  it.each(["https://discord.com/api/webhooks/", "https://discordapp.com/api/webhooks/"])(
    "accepts a webhook URL starting with %s",
    async (prefix) => {
      const read = await readNotifyConfig(
        await homeWith({ discord_webhook_url: `${prefix}${SECRET}` }),
      );
      expect(read.kind).toBe("ok");
      if (read.kind === "ok") expect(read.config.discordWebhookUrl).toBe(`${prefix}${SECRET}`);
    },
  );

  it("fills defaults for an empty object", async () => {
    const read = await readNotifyConfig(await homeWith({}));
    expect(read.kind).toBe("ok");
    if (read.kind !== "ok") return;
    expect(read.config.discordWebhookUrl).toBeNull();
    expect(read.config.toast).toBe(true);
    expect([...read.config.events].sort()).toEqual(
      ["done", "failed", "needs_permission", "stalled"].sort(),
    );
    expect(read.config.quietUnderMs).toBe(120_000);
  });

  it("reads the given fields", async () => {
    const read = await readNotifyConfig(
      await homeWith({
        discord_webhook_url: WEBHOOK,
        toast: false,
        events: ["failed"],
        quiet_under_seconds: 0,
      }),
    );
    expect(read).toEqual({
      kind: "ok",
      config: {
        discordWebhookUrl: WEBHOOK,
        toast: false,
        events: new Set(["failed"]),
        quietUnderMs: 0,
        seenGraceMs: 90_000,
        groupBatches: true,
      },
    });
  });

  it("accepts a file saved with a BOM", async () => {
    const read = await readNotifyConfig(
      await homeWith(`\uFEFF${JSON.stringify({ toast: false })}`),
    );
    expect(read.kind).toBe("ok");
  });

  it("rejects an unknown event name", async () => {
    const read = await readNotifyConfig(await homeWith({ events: ["done", "exploded"] }));
    expect(read.kind).toBe("invalid");
  });
});

describe("formatNotice", () => {
  it.each([
    ["done", "[완료]"],
    ["failed", "[실패]"],
    ["needs_permission", "[승인 필요]"],
    ["stalled", "[멈춤?]"],
  ] as const)("titles %s with %s and the job name", (event, label) => {
    const text = formatNotice(notice({ event, title: "로그인 고치기", role: "구현" }));
    expect(text.title).toBe(`${label} 로그인 고치기`);
  });

  it("names the job by title, then role, then provider", () => {
    expect(formatNotice(notice({ title: "제목", role: "리뷰" })).title).toBe("[완료] 제목");
    expect(formatNotice(notice({ title: null, role: "리뷰" })).title).toBe("[완료] 리뷰");
    expect(formatNotice(notice({ title: null, role: null })).title).toBe("[완료] codex");
  });

  it("writes provider, role, elapsed time and job ID on the body line", () => {
    const n = notice({ role: "리뷰", elapsedMs: 11 * MIN + 23_000 });
    expect(formatNotice(n).body.split("\n")[0]).toBe(`codex, 리뷰 · 11분 23초 · ${n.jobId}`);
    const plain = notice({ elapsedMs: 45_000 });
    expect(formatNotice(plain).body).toBe(`codex · 45초 · ${plain.jobId}`);
  });

  it("adds only the first sentence of a failure on the next line", () => {
    const text = formatNotice(
      notice({ event: "failed", error: "빌드가 깨졌습니다. 로그를 보고 다시 시키세요." }),
    );
    const lines = text.body.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("빌드가 깨졌습니다.");
  });

  it("cuts a long failure sentence to 120 characters", () => {
    const text = formatNotice(notice({ event: "failed", error: "가".repeat(300) }));
    const second = text.body.split("\n")[1] ?? "";
    expect(second.length).toBeGreaterThan(0);
    expect(second.length).toBeLessThanOrEqual(120);
    expect(second.startsWith("가".repeat(100))).toBe(true);
  });

  it("does not add an error line to other events", () => {
    const text = formatNotice(notice({ event: "done", error: "남은 오류" }));
    expect(text.body).not.toContain("남은 오류");
  });

  it("says how long ago the model was last active when stalled", () => {
    const text = formatNotice(
      notice({
        event: "stalled",
        elapsedMs: 15 * MIN,
        lastActivityAt: new Date(Date.parse(AT) - 12 * MIN).toISOString(),
      }),
    );
    expect(text.body.split("\n")[1]).toBe("마지막 모델 활동 12분 전");
  });
});

describe("formatDuration", () => {
  it.each([
    [45_000, "45초"],
    [11 * MIN + 23_000, "11분 23초"],
    [62 * MIN, "1시간 2분"],
  ])("formats %i ms as %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe("sendDiscord", () => {
  const text = { title: "[완료] 리뷰", body: "codex · 45초 · vc-1" };

  it("posts the exact JSON body to the webhook", async () => {
    const fetch = fakeFetch(204);
    expect(await sendDiscord(WEBHOOK, text, fetch.fn, 1000)).toBeNull();
    expect(fetch.calls).toHaveLength(1);
    const [call] = fetch.calls;
    expect(call?.url).toBe(WEBHOOK);
    expect(call?.init.method).toBe("POST");
    expect(JSON.parse(String(call?.init.body))).toEqual({
      content: "**[완료] 리뷰**\ncodex · 45초 · vc-1",
      username: "Vocaloid Company",
      allowed_mentions: { parse: [] },
    });
  });

  it.each([400, 404, 429, 500])(
    "fails on HTTP %i without retrying or leaking the URL",
    async (status) => {
      const fetch = fakeFetch(status);
      const reason = await sendDiscord(WEBHOOK, text, fetch.fn, 1000);
      expect(reason).not.toBeNull();
      expect(reason).not.toContain(SECRET);
      expect(reason).not.toContain("discord.com");
      expect(fetch.calls).toHaveLength(1);
    },
  );

  it("fails when the request does not finish in time", async () => {
    const hanging = (async (_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    const started = Date.now();
    const reason = await sendDiscord(WEBHOOK, text, hanging, 50);
    expect(reason).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("keeps the URL out of a network error", async () => {
    const failing = (async (url: string) => {
      throw new TypeError(`fetch failed for ${url}`);
    }) as unknown as typeof fetch;
    const reason = await sendDiscord(WEBHOOK, text, failing, 1000);
    expect(reason).not.toBeNull();
    expect(reason).not.toContain(SECRET);
  });
});

describe("showToast", () => {
  const text = { title: "[실패] 빌드 'x' $(rm)", body: "codex · 45초 · vc-1\n오류." };

  it("passes title and body through environment variables, not arguments", async () => {
    const run = vi.fn(async (_args: string[], _env: NodeJS.ProcessEnv, _timeoutMs: number) => {});
    expect(await showToast(text, run, 1000)).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
    const [args, env] = run.mock.calls[0] ?? [[], {} as NodeJS.ProcessEnv];
    expect(env.VC_TOAST_TITLE).toBe(text.title);
    expect(env.VC_TOAST_BODY).toBe(text.body);
    const joined = args.join(" ");
    expect(joined).not.toContain(text.title);
    expect(joined).not.toContain("빌드");
    expect(joined).not.toContain("vc-1");
  });

  it("fails when PowerShell exits with a nonzero code", async () => {
    const run = vi.fn(async () => {
      throw Object.assign(new Error("Command failed"), { code: 1 });
    });
    expect(await showToast(text, run, 1000)).not.toBeNull();
  });
});

describe("createNotifier", () => {
  function channels(platform: NodeJS.Platform = "win32", status = 204) {
    const fetch = fakeFetch(status);
    const runPowerShell = vi.fn(async () => {});
    return { fetch, runPowerShell, options: { fetch: fetch.fn, runPowerShell, platform } };
  }

  it("sends nothing and reports nothing when notify.json is missing", async () => {
    const c = channels();
    const notify = createNotifier(await temporaryDir(), c.options);
    expect(await notify(notice({ elapsedMs: 10 * MIN }))).toEqual([]);
    expect(c.fetch.calls).toHaveLength(0);
    expect(c.runPowerShell).not.toHaveBeenCalled();
  });

  it("reports a config failure without sending when the file is broken", async () => {
    const c = channels();
    const notify = createNotifier(await homeWith("{"), c.options);
    const failures = await notify(notice({ elapsedMs: 10 * MIN }));
    expect(failures).toHaveLength(1);
    expect(failures[0]?.channel).toBe("config");
    expect(c.fetch.calls).toHaveLength(0);
    expect(c.runPowerShell).not.toHaveBeenCalled();
  });

  it("keeps a disallowed webhook URL out of the config failure", async () => {
    const c = channels();
    const url = `https://evil.example.com/api/webhooks/${SECRET}`;
    const notify = createNotifier(await homeWith({ discord_webhook_url: url }), c.options);
    const failures = await notify(notice({ elapsedMs: 10 * MIN }));
    expect(failures.map((f) => f.channel)).toEqual(["config"]);
    expect(JSON.stringify(failures)).not.toContain(SECRET);
    expect(c.fetch.calls).toHaveLength(0);
  });

  it("sends to Discord and toast on Windows", async () => {
    const c = channels("win32");
    const notify = createNotifier(await homeWith({ discord_webhook_url: WEBHOOK }), c.options);
    expect(await notify(notice({ elapsedMs: 10 * MIN }))).toEqual([]);
    expect(c.fetch.calls).toHaveLength(1);
    expect(c.runPowerShell).toHaveBeenCalledTimes(1);
  });

  it("skips the toast when not on Windows", async () => {
    const c = channels("linux");
    const notify = createNotifier(await homeWith({ discord_webhook_url: WEBHOOK }), c.options);
    expect(await notify(notice({ elapsedMs: 10 * MIN }))).toEqual([]);
    expect(c.fetch.calls).toHaveLength(1);
    expect(c.runPowerShell).not.toHaveBeenCalled();
  });

  it("skips the toast when toast is false", async () => {
    const c = channels("win32");
    const notify = createNotifier(await homeWith({ toast: false }), c.options);
    await notify(notice({ elapsedMs: 10 * MIN }));
    expect(c.runPowerShell).not.toHaveBeenCalled();
  });

  it("returns channel failures without the URL and does not throw", async () => {
    const c = channels("win32", 500);
    c.runPowerShell.mockRejectedValue(Object.assign(new Error("failed"), { code: 1 }));
    const notify = createNotifier(await homeWith({ discord_webhook_url: WEBHOOK }), c.options);
    const failures = await notify(notice({ elapsedMs: 10 * MIN }));
    expect(failures.map((f) => f.channel).sort()).toEqual(["discord", "toast"]);
    expect(JSON.stringify(failures)).not.toContain(SECRET);
  });

  it("sends only the configured events", async () => {
    const c = channels("linux");
    const notify = createNotifier(
      await homeWith({ discord_webhook_url: WEBHOOK, events: ["failed"] }),
      c.options,
    );
    await notify(notice({ event: "done", elapsedMs: 10 * MIN }));
    await notify(notice({ event: "stalled", elapsedMs: 10 * MIN }));
    expect(c.fetch.calls).toHaveLength(0);
    await notify(notice({ event: "failed", elapsedMs: 10 * MIN, error: "오류." }));
    expect(c.fetch.calls).toHaveLength(1);
  });

  it("stays quiet for short done and failed turns but always sends approvals and stalls", async () => {
    const c = channels("linux");
    const notify = createNotifier(
      await homeWith({ discord_webhook_url: WEBHOOK, quiet_under_seconds: 120 }),
      c.options,
    );
    await notify(notice({ event: "done", elapsedMs: 119_000 }));
    await notify(notice({ event: "failed", elapsedMs: 30_000, error: "오류." }));
    expect(c.fetch.calls).toHaveLength(0);
    await notify(notice({ event: "needs_permission", elapsedMs: 1_000 }));
    await notify(notice({ event: "stalled", elapsedMs: 1_000 }));
    expect(c.fetch.calls).toHaveLength(2);
    await notify(notice({ event: "done", elapsedMs: 121_000 }));
    expect(c.fetch.calls).toHaveLength(3);
  });

  it("uses the default 120 seconds when quiet_under_seconds is omitted, and 0 sends all", async () => {
    const c = channels("linux");
    const home = await homeWith({ discord_webhook_url: WEBHOOK });
    const notify = createNotifier(home, c.options);
    await notify(notice({ event: "done", elapsedMs: 60_000 }));
    expect(c.fetch.calls).toHaveLength(0);
    // 보낼 때마다 파일을 새로 읽는다.
    await writeFile(
      notifyConfigPath(home),
      JSON.stringify({ discord_webhook_url: WEBHOOK, quiet_under_seconds: 0 }),
    );
    await notify(notice({ event: "done", elapsedMs: 1_000 }));
    expect(c.fetch.calls).toHaveLength(1);
  });

  it("never puts a prompt or working folder into the Discord message", async () => {
    const c = channels("linux");
    const notify = createNotifier(await homeWith({ discord_webhook_url: WEBHOOK }), c.options);
    await notify(notice({ event: "failed", elapsedMs: 10 * MIN, error: "실패했습니다." }));
    const body = String(c.fetch.calls[0]?.init.body);
    const content = JSON.parse(body).content as string;
    expect(content.split("\n")).toHaveLength(3);
    expect(content).not.toMatch(/[A-Z]:\\|\/home\//);
  });
});
