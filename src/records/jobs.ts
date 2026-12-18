// 기록부가 세는 작업 목록. 남은 작업과 지운 작업의 요약을 합친다.
import type { Engine, JobFacts } from "../engine/types.js";

export async function knownJobs(engine: Engine): Promise<JobFacts[]> {
  const [live, archived] = await Promise.all([engine.recent(new Date(0)), engine.archived()]);
  const liveIds = new Set(live.map((job) => job.jobId));
  return [...live, ...archived.filter((job) => !liveIds.has(job.jobId))];
}
