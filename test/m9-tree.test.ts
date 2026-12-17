import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  type CliProcess,
  killTree,
  killTreeWarning,
  launchCli,
  workerEnv,
} from "../src/engine/local/cli-process.js";
import { temporaryDir } from "./m2-fixtures.js";

/** true면 다음 taskkill 한 번이 없는 PID를 대상으로 돌아 실패한다 */
const taskkill = vi.hoisted(() => ({ failNext: false, calls: 0 }));

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const sabotage = (file: unknown, args: unknown) => {
    if (!/taskkill/i.test(String(file)) || !Array.isArray(args)) return args;
    taskkill.calls++;
    if (!taskkill.failNext) return args;
    taskkill.failNext = false;
    return args.map((value) => (/^\d+$/.test(value) ? "2147483632" : value));
  };
  const wrap = (fn: (...input: never[]) => unknown) =>
    ((file: unknown, args: unknown, ...rest: unknown[]) =>
      (fn as (...input: unknown[]) => unknown)(file, sabotage(file, args), ...rest)) as never;
  return {
    ...original,
    spawn: wrap(original.spawn),
    spawnSync: wrap(original.spawnSync),
    execFile: wrap(original.execFile),
    execFileSync: wrap(original.execFileSync),
  };
});

// Windows의 libuv는 detached가 아닌 자식을 부모와 함께 끝낸다. 그러면 부모만 꺼도 통과하므로
// Windows에서는 detached로 띄운다. 그 밖에서는 killTree가 프로세스 그룹을 끄므로 그룹에 남긴다.
const NODE_SCRIPT = `
const { spawn } = require("node:child_process");
const depth = Number(process.argv[2]);
if (depth > 0) {
  const child = spawn(process.execPath, [__filename, String(depth - 1)], {
    stdio: ["ignore", "inherit", "ignore"],
    detached: process.platform === "win32",
    windowsHide: true,
  });
  child.unref();
}
process.stdout.write("pid:" + process.pid + "\\n");
setInterval(() => {}, 1000);
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  // 거둘 부모가 없는 컨테이너에서는 끝난 프로세스가 좀비로 남는다.
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

async function tree(depth: number) {
  const dir = await temporaryDir();
  const script = join(dir, "tree.cjs");
  await writeFile(script, NODE_SCRIPT);
  const child = launchCli({
    exe: process.execPath,
    args: [script, String(depth)],
    cwd: process.cwd(),
    env: workerEnv({}),
  });
  const pids = new Set<number>();
  onTestFinished(() => {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 이미 끝났다.
      }
    }
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
    for (const [, pid] of output.matchAll(/pid:(\d+)\n/g)) pids.add(Number(pid));
  });
  await vi.waitFor(() => expect(pids.size).toBe(depth + 1), { timeout: 10_000 });
  return { child, pids: [...pids] };
}

const ended = (child: CliProcess) => child.exitCode !== null || child.signalCode !== null;

describe("killTree", () => {
  it("leaves no child or grandchild running", async () => {
    const { child, pids } = await tree(2);
    expect(pids.every(alive)).toBe(true);
    expect(await killTree(child)).toBe(true);
    expect(ended(child)).toBe(true);
    await vi.waitFor(() => expect(pids.filter(alive)).toEqual([]), { timeout: 5000 });
  }, 20_000);

  it("returns without error for a process that already ended", async () => {
    const child = launchCli({
      exe: process.execPath,
      args: ["-e", ""],
      cwd: process.cwd(),
      env: workerEnv({}),
    });
    child.stdout.resume();
    child.stderr.resume();
    await once(child, "close");
    const started = Date.now();
    await expect(killTree(child)).resolves.toBe(true);
    expect(Date.now() - started).toBeLessThan(4000);
  });
});

describe("killTree when killing does not work", () => {
  it.runIf(process.platform === "win32")(
    "runs taskkill once more and still ends the whole tree",
    async () => {
      const { child, pids } = await tree(2);
      taskkill.calls = 0;
      taskkill.failNext = true;
      expect(await killTree(child)).toBe(true);
      expect(taskkill.calls).toBe(2);
      await vi.waitFor(() => expect(pids.filter(alive)).toEqual([]), { timeout: 5000 });
    },
    30_000,
  );

  it("answers false when the process cannot be confirmed to have ended", async () => {
    // 어느 운영체제에도 없는 PID다. 끝났다는 알림이 오지 않는 프로세스를 흉내 낸다.
    const stuck = Object.assign(new EventEmitter(), {
      pid: 2_147_483_632,
      exitCode: null,
      signalCode: null,
      kill: () => false,
    });
    await expect(killTree(stuck as unknown as CliProcess)).resolves.toBe(false);
  }, 30_000);

  it("words the warning with the PID to look for", () => {
    expect(killTreeWarning(4321)).toContain(
      "[프로세스를 끄지 못했습니다. 작업 관리자에서 확인하세요: PID 4321]",
    );
  });
});
