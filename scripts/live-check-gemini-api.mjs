// gemini-api 일꾼을 진짜 키로 확인한다. 먼저 dist-next에 빌드한다. 사용: node scripts/live-check-gemini-api.mjs <저장소 경로>
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repo = process.argv[2];
const { engineFromEnv } = await import(
  pathToFileURL(join(repo, "dist-next/engine/from-env.js")).href
);
const engine = engineFromEnv();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ids = [];

async function finish(id, label) {
  const t = Date.now();
  for (;;) {
    const s = await engine.status(id);
    if (s.state !== "running" && s.state !== "needs_permission") {
      const r = await engine.result(id);
      console.log(
        `\n=== ${label} (${id}) state=${r.state} ${Math.round((Date.now() - t) / 1000)}s`,
      );
      console.log("error:", r.error);
      console.log("text:", (r.text ?? "").slice(0, 1500));
      return r;
    }
    await sleep(3000);
  }
}

async function start(prompt, extra = {}) {
  const { jobId } = await engine.start({
    provider: "gemini-api",
    cwd: repo,
    prompt,
    network: { domains: [] },
    ...extra,
  });
  ids.push(jobId);
  return jobId;
}

// 1. 요약
const a = await start(
  "이 영상을 세 문장으로 요약해 줘. 근거 장면에 MM:SS 시각을 붙여 줘. https://youtu.be/jNQXAC9IVRw",
);
await finish(a, "1 요약");

// 2. 후속 질문(영상 주소 없이)
await engine.steer(a, "방금 영상에서 화자가 동물의 어떤 신체 부위를 언급했어? 시각도 알려 줘.");
await sleep(4000);
await finish(a, "2 후속 질문");

// 3. 두 영상 비교
const b = await start(
  "두 영상의 길이, 주제, 분위기를 표로 비교해 줘. https://www.youtube.com/watch?v=jNQXAC9IVRw https://www.youtube.com/watch?v=9hE5-98ZeCg",
);
await finish(b, "3 두 영상 비교");

// 4. 중단
const c = await start("이 영상을 자세히 요약해 줘. https://www.youtube.com/watch?v=9hE5-98ZeCg");
await sleep(4000);
console.log("\n=== 4 중단:", JSON.stringify(await engine.cancel(c)));
await finish(c, "4 중단 뒤");

// 5. 없는 영상
const d = await start("이 영상을 요약해 줘. https://www.youtube.com/watch?v=zzzzzzzzzzz");
await finish(d, "5 없는 영상");

// 6. 도메인을 열면 거절
try {
  await engine.start({
    provider: "gemini-api",
    cwd: repo,
    prompt: "x",
    network: { domains: ["example.com"] },
  });
  console.log("\n=== 6 도메인: 거절되지 않음 (문제)");
} catch (error) {
  console.log("\n=== 6 도메인 거절:", error.message);
}

// 7. 사용량
console.log(
  "\n=== 7 usage:",
  JSON.stringify(await engine.usage({ since: new Date(0), jobIds: ids }), null, 1),
);

// 8. 키가 작업 기록에 남았는지(값은 찍지 않는다)
const home = process.env.VOCALOID_HOME?.trim() || join(homedir(), ".vocaloid-company");
const key =
  process.env.GEMINI_API_KEY?.trim() ||
  readFileSync(join(home, "gemini-api-key.txt"), "utf8").split(/\r?\n/)[0].trim();
let leaked = false;
for (const id of ids) {
  const dir = join(home, "jobs", id);
  for (const name of readdirSync(dir, { recursive: true })) {
    try {
      if (readFileSync(join(dir, String(name)), "utf8").includes(key)) leaked = true;
    } catch {}
  }
}
console.log("\n=== 8 키가 작업 기록에 있음:", leaked);
