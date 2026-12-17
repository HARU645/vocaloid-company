import { randomUUID } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CliUpdater, type UpdateOptions, updateCli } from "../src/engine/local/cli-update.js";
import { CliVersions } from "../src/engine/local/cli-versions.js";
import { acquireLock } from "../src/engine/local/lock.js";
import type { SelftestReport } from "../src/engine/local/selftest-kit.js";
import { UPDATERS } from "../src/engine/local/updaters.js";
import { NoticeStore } from "../src/notices.js";
import { temporaryDir } from "./m2-fixtures.js";

const current = "3.1.0";
const next = "3.2.0";
const pass: SelftestReport = { ok: true, breach: false, problems: [] };
const missing: SelftestReport = { ok: false, breach: false, problems: ["로그인 실패"] };
const breach: SelftestReport = { ok: false, breach: true, problems: ["밖 쓰기 성공"] };

interface FakeRelease {
  version: string;
}

/** 잠금은 OS 전체에 걸리므로 시험마다 이름을 새로 만든다. */
function fakeUpdater(home: string) {
  const cli = `fake${randomUUID().slice(0, 8)}`;
  const manifest: FakeRelease = { version: next };
  const versions = new CliVersions(home, { name: cli, exe: "fake.exe" });
  const latest = vi.fn(async (_fetcher: typeof fetch) => ({ ...manifest }));
  const install = vi.fn(async (release: FakeRelease, into: CliVersions) => {
    const path = into.exePath(release.version);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "fake");
  });
  const updater: CliUpdater<FakeRelease> = {
    cli,
    worker: `일꾼${cli}`,
    accountHint: `계정힌트${cli}`,
    rejectedHint: `고칠곳${cli}`,
    versions: (companyHome) => new CliVersions(companyHome, { name: cli, exe: "fake.exe" }),
    latest,
    install,
    selftest: async () => {
      throw new Error("updateCli는 options.test로 시험해야 한다");
    },
  };
  return { cli, manifest, versions, latest, install, updater };
}

function fixture(home: string) {
  const fake = fakeUpdater(home);
  const notices = new NoticeStore(home);
  const test = vi.fn<UpdateOptions["test"]>().mockResolvedValue(pass);
  const fetcher = vi.fn<typeof fetch>(async () => {
    throw new Error("가짜 업데이터는 fetcher를 직접 쓰지 않는다");
  });
  return {
    ...fake,
    home,
    notices,
    test,
    run: (retry = false) =>
      updateCli(fake.updater, { companyHome: home, notices, test, retry, fetcher, log: vi.fn() }),
    notice: () => notices.read(fake.cli),
  };
}

let home: string;
let f: ReturnType<typeof fixture>;

beforeEach(async () => {
  home = await temporaryDir();
  f = fixture(home);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("네트워크 금지")));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function seed(extra: { previous?: string; blocked?: string } = {}) {
  const path = f.versions.exePath(current);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "fake");
  await f.versions.setCurrent({ version: current, ...extra });
}

describe("§2 공통 업데이트 흐름", () => {
  it("새 버전이 통과하면 cli 이름의 폴더와 알림 파일만 쓴다", async () => {
    await seed();
    await f.notices.write("agy", {
      message: "린 알림",
      checkedAt: new Date().toISOString(),
      lastError: null,
    });
    expect(await f.run()).toBe("updated");
    expect(f.test.mock.calls).toEqual([[next]]);
    expect(f.install).toHaveBeenCalledTimes(1);
    expect(await f.versions.current()).toEqual({ version: next, previous: current });
    expect(await f.notice()).toMatchObject({ message: null, lastError: null });
    expect((await readdir(join(home, "notices"))).sort()).toEqual(
      ["agy.json", `${f.cli}.json`].sort(),
    );
    expect((await f.notices.read("agy"))?.message).toBe("린 알림");
    expect(await readdir(join(home, "clis"))).toEqual([f.cli]);
  });

  it("목록의 버전이 지금 버전이면 받지도 시험하지도 않는다", async () => {
    await seed();
    f.manifest.version = current;
    expect(await f.run()).toBe("up_to_date");
    expect(f.install).not.toHaveBeenCalled();
    expect(f.test).not.toHaveBeenCalled();
  });

  it("새 버전이 떨어지고 대조군이 통과하면 rejectedHint와 버전을 알린다", async () => {
    await seed();
    f.test.mockResolvedValueOnce(missing).mockResolvedValueOnce(pass);
    expect(await f.run()).toBe("rejected");
    expect(f.test.mock.calls).toEqual([[next], [current]]);
    const message = (await f.notice())?.message ?? "";
    expect(message).toContain(next);
    expect(message).toContain(f.updater.rejectedHint);
    expect(await f.versions.has(next)).toBe(false);
  });

  it("둘 다 떨어지면 inconclusive이고 accountHint를 알린다", async () => {
    await seed();
    f.test.mockResolvedValue(missing);
    expect(await f.run()).toBe("inconclusive");
    const message = (await f.notice())?.message ?? "";
    expect(message).toContain(f.updater.accountHint);
    expect(await f.versions.has(next)).toBe(true);
  });

  it("쓰던 버전의 breach는 blocked를 적고 알림에 일꾼 이름이 나온다", async () => {
    await seed();
    f.test.mockResolvedValueOnce(missing).mockResolvedValueOnce(breach);
    expect(await f.run()).toBe("rejected");
    expect((await f.versions.current())?.blocked).toMatch(/\S/);
    expect((await f.notice())?.message ?? "").toContain(f.updater.worker);
  });

  it("쓰던 버전이 없고 새 버전이 떨어지면 그 일꾼을 쓸 수 없다고 알린다", async () => {
    f.test.mockResolvedValue(missing);
    expect(await f.run()).toBe("rejected");
    expect(f.test.mock.calls).toEqual([[next]]);
    expect((await f.notice())?.message ?? "").toContain(f.updater.worker);
  });

  it("설치 실패는 던지고 lastError만 그 cli의 알림에 남긴다", async () => {
    await seed();
    const old = { message: "이전", checkedAt: "2026-01-01T00:00:00Z", lastError: null };
    await f.notices.write(f.cli, old);
    f.install.mockRejectedValueOnce(new Error("해시 불일치"));
    await expect(f.run()).rejects.toThrow();
    expect(f.test).not.toHaveBeenCalled();
    expect(await f.versions.current()).toEqual({ version: current });
    expect(await f.notice()).toMatchObject({
      message: old.message,
      checkedAt: old.checkedAt,
      lastError: expect.stringMatching(/\S/),
    });
  });
});

describe("§3 잠금은 CLI마다 vc-update-<cli>", () => {
  it("같은 cli의 잠금이 잡혀 있으면 busy이고 아무것도 하지 않는다", async () => {
    await seed();
    const lock = await acquireLock(`vc-update-${f.cli}`);
    expect(lock).not.toBeNull();
    try {
      expect(await f.run()).toBe("busy");
      expect(f.latest).not.toHaveBeenCalled();
      expect(f.test).not.toHaveBeenCalled();
      expect(await f.versions.current()).toEqual({ version: current });
    } finally {
      await lock?.release();
    }
  });

  it("다른 cli의 업데이트가 도는 중이어도 막히지 않는다", async () => {
    await seed();
    const other = fixture(home);
    let inner: string | undefined;
    f.test.mockImplementationOnce(async () => {
      inner = await other.run();
      return pass;
    });
    expect(await f.run()).toBe("updated");
    expect(inner).toBe("updated");
    expect(other.test).toHaveBeenCalled();
  });

  it("다른 cli의 잠금을 잡아도 busy가 아니다", async () => {
    await seed();
    const lock = await acquireLock(`vc-update-${f.cli}x`);
    try {
      expect(await f.run()).toBe("updated");
    } finally {
      await lock?.release();
    }
  });
});

describe("§2 updaters 목록", () => {
  it("agy, codex, claude 순서다", () => {
    expect(UPDATERS.map((u) => u.cli)).toEqual(["agy", "codex", "claude"]);
  });
});
