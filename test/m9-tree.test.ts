import { ChildProcess, execFile } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  type CliProcess,
  killTree,
  launchCli,
  workerEnv,
} from "../src/engine/local/cli-process.js";
import { temporaryDir } from "./m2-fixtures.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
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
  it.runIf(process.platform === "win32")(
    "taskkill이 실패해도 5초 안에 exit한 경우만 성공한다",
    async () => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      onTestFinished(() => timeout.mockRestore());
      for (const exits of [true, false]) {
        const child = Object.assign(new ChildProcess(), { pid: 123 }) as CliProcess;
        const deadline = new AbortController();
        timeout.mockReturnValueOnce(deadline.signal);
        vi.mocked(execFile).mockImplementationOnce((_file, _args, _options, callback) => {
          callback?.(new Error("taskkill failed"), "", "");
          return new ChildProcess();
        });
        const result = killTree(child);
        await new Promise((resolve) => setImmediate(resolve));
        expect(timeout).toHaveBeenCalledWith(5000);
        expect(child.listenerCount("exit")).toBe(1);
        if (exits) {
          Object.assign(child, { exitCode: 0 });
          child.emit("exit", 0, null);
        } else {
          deadline.abort();
        }
        await expect(result).resolves.toBe(exits);
      }
    },
  );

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
