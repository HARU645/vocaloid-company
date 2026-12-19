#!/usr/bin/env node
// 실행기 진입점. 서버가 작업마다 하나씩 따로 띄우고, 서버가 꺼져도 계속 돈다.
import { readNotifyConfig } from "../../notify/config.js";
import { createNotifier } from "../../notify/notifier.js";
import { createDrivers } from "./drivers.js";
import { JobStore, resolveCompanyHome } from "./job-store.js";
import { runJob } from "./runner.js";

const jobId = process.argv[2];
const home = resolveCompanyHome();
if (jobId === undefined) {
  process.exitCode = 1;
} else {
  const store = new JobStore(home);
  try {
    // 알림을 보내지 않는 설정이면 기다릴 까닭이 없다.
    const read = await readNotifyConfig(home);
    const timing = read.kind === "ok" ? read.config : null;
    await runJob(store, jobId, createDrivers(home), {
      notify: createNotifier(home),
      noticeGraceMs: timing?.seenGraceMs ?? 0,
      groupBatches: timing?.groupBatches ?? true,
    });
  } catch (error) {
    // 화면이 없으므로 이유를 작업 폴더에 남긴다.
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    await store
      .appendEvent(jobId, JSON.stringify({ event: "runner_error", error: detail }))
      .catch(() => undefined);
    process.exitCode = 1;
  }
}
