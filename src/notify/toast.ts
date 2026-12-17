// Windows 알림(토스트). 설치 없이 Windows PowerShell의 WinRT로 띄운다. 글은 명령줄이 아니라 환경 변수로 넘긴다.
import { execFile } from "node:child_process";
import type { NoticeText } from "./message.js";

// Windows PowerShell 자신의 앱 ID. 등록된 앱 ID가 있어야 토스트가 보인다.
const APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

const SCRIPT = `$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$texts = $xml.GetElementsByTagName('text')
$texts.Item(0).AppendChild($xml.CreateTextNode($env:VC_TOAST_TITLE)) | Out-Null
$texts.Item(1).AppendChild($xml.CreateTextNode($env:VC_TOAST_BODY)) | Out-Null
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${APP_ID}').Show($toast)`;

export type RunPowerShell = (
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => Promise<void>;

export const runPowerShell: RunPowerShell = (args, env, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile("powershell.exe", args, { env, timeout: timeoutMs, windowsHide: true }, (error) =>
      error ? reject(error) : resolve(),
    );
  });

export function toastArgs(): string[] {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    Buffer.from(SCRIPT, "utf16le").toString("base64"),
  ];
}

/** 성공하면 null, 실패하면 짧은 이유. */
export async function showToast(
  text: NoticeText,
  run: RunPowerShell = runPowerShell,
  timeoutMs = 10_000,
): Promise<string | null> {
  try {
    await run(
      toastArgs(),
      { ...process.env, VC_TOAST_TITLE: text.title, VC_TOAST_BODY: text.body },
      timeoutMs,
    );
    return null;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return code !== undefined
      ? `exit ${String(code)}`
      : error instanceof Error
        ? error.name
        : "error";
  }
}
