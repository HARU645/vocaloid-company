// 알림 한 건의 글. 결과 본문, 경로, 프롬프트는 넣지 않는다.
import type { JobNotice } from "../engine/types.js";

const LABEL: Record<JobNotice["event"], string> = {
  done: "[완료]",
  failed: "[실패]",
  needs_permission: "[승인 필요]",
  stalled: "[멈춤?]",
};
const ERROR_MAX = 120;

export interface NoticeText {
  title: string;
  body: string;
}

export function formatNotice(notice: JobNotice): NoticeText {
  const name = notice.title ?? notice.role ?? notice.provider;
  const who = notice.role ? `${notice.provider}, ${notice.role}` : notice.provider;
  const lines = [`${who} · ${formatDuration(notice.elapsedMs)} · ${notice.jobId}`];
  if (notice.event === "failed" && notice.error) lines.push(firstSentence(notice.error));
  if (notice.event === "stalled") {
    const last = notice.lastActivityAt ? Date.parse(notice.lastActivityAt) : Number.NaN;
    const idle = Number.isNaN(last) ? notice.elapsedMs : Date.parse(notice.at) - last;
    lines.push(`마지막 모델 활동 ${Math.max(0, Math.floor(idle / 60_000))}분 전`);
  }
  return { title: `${LABEL[notice.event]} ${name}`, body: lines.join("\n") };
}

/** 45초, 11분 23초, 1시간 2분. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}시간 ${minutes}분`;
  if (minutes > 0) return `${minutes}분 ${seconds}초`;
  return `${seconds}초`;
}

function firstSentence(text: string): string {
  const match = /^.*?[.!?。](?=\s|$)/s.exec(text.trim());
  const sentence = (match?.[0] ?? text.trim()).replace(/\s+/g, " ");
  return sentence.length > ERROR_MAX ? `${sentence.slice(0, ERROR_MAX - 1)}…` : sentence;
}
