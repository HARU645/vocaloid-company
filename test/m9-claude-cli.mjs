// 가짜 claude 프로세스. 입력이 닫히면 끝난다. stubborn이면 남고, child면 자식을 하나 띄운다.
// noisy면 stderr에 2MB를 쓴다.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const flags = new Set((process.env.FAKE_CLAUDE_FLAGS ?? "").split(","));
const record = (pid) => appendFileSync(process.env.FAKE_CLAUDE_PIDS, `${pid}\n`);

if (flags.has("child")) {
  // Windows에서 detached가 아니면 부모가 죽을 때 저절로 꺼져, 트리를 끄는지 볼 수 없다.
  // Windows가 아니면 같은 프로세스 그룹에 있어야 그룹 종료가 닿는다.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    detached: process.platform === "win32",
    windowsHide: true,
  });
  child.unref();
  record(child.pid);
}
record(process.pid);
if (flags.has("noisy")) {
  // 상대가 stderr를 읽지 않으면 파이프가 차서 "ready"를 영영 보내지 못한다.
  process.stderr.write(`${"x".repeat(2_000_000)}\nSTDERR-TAIL-MARKER\n`, () =>
    process.stdout.write("ready\n"),
  );
}
process.stdin.on("data", () => {});
process.stdin.on("end", () => {
  if (!flags.has("stubborn")) process.exit(0);
});
if (flags.has("stubborn")) setInterval(() => {}, 1000);
