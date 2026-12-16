import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgyDriver } from "../src/engine/local/agy/driver.js";
import { fetchRelease } from "../src/engine/local/agy/release.js";
import type { SelftestReport } from "../src/engine/local/agy/selftest.js";
import { type UpdateOptions, updateAgy } from "../src/engine/local/agy/update.js";
import { AgyVersions, type CurrentVersion } from "../src/engine/local/agy/versions.js";
import { JobStore, newJobId } from "../src/engine/local/job-store.js";
import * as locks from "../src/engine/local/lock.js";
import { NoticeStore } from "../src/notices.js";
import { temporaryDir } from "./m2-fixtures.js";

const current = "1.5.0";
const next = "1.6.0";
const previous = "1.4.0";
const binary = "fake agy";
const release = {
  version: next,
  url: "https://example.org/agy.exe",
  sha512: createHash("sha512").update(binary).digest("hex").toUpperCase(),
};
const pass = { ok: true, breach: false, problems: [] };
const missing = { ok: false, breach: false, problems: ["로그인 실패"] };
const breach = { ok: false, breach: true, problems: ["외부 쓰기 성공"] };
const oldNotice = {
  message: "이전 알림",
  checkedAt: "2026-01-01T00:00:00Z",
  lastError: "이전 오류",
};

function fixture(home: string) {
  const notices = new NoticeStore(home);
  const versions = new AgyVersions(home);
  const manifest = { ...release };
  const download = vi.fn(() => new Response(binary));
  const fetcher = vi.fn<typeof fetch>(async (url) =>
    String(url) === release.url ? download() : Response.json(manifest),
  );
  const test = vi.fn<UpdateOptions["test"]>().mockResolvedValue(pass);
  return {
    home,
    notices,
    versions,
    manifest,
    download,
    fetcher,
    test,
    run: (retry = false) =>
      updateAgy({ companyHome: home, notices, fetcher, test, retry, log: vi.fn() }),
    notice: () => notices.read("agy"),
    rejected: () =>
      readFile(join(versions.dir, "rejected.json"), "utf8").then((text) => JSON.parse(text)),
  };
}

let f: ReturnType<typeof fixture>;

beforeEach(async () => {
  f = fixture(await temporaryDir());
  // 실제 자동 업데이트와 잠금 이름만 분리하고, 경합은 같은 OS 잠금으로 확인한다.
  const acquire = locks.acquireLock;
  const updateId = newJobId();
  vi.spyOn(locks, "acquireLock").mockImplementation((id) =>
    acquire(id === "vc-update-agy" ? updateId : id),
  );
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("fetcher 누락")));
  vi.spyOn(AgyVersions.prototype, "reportedVersion").mockImplementation(async (version) => version);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function install(version: string) {
  const path = f.versions.exePath(version);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, binary);
}

async function seed(extra: Partial<CurrentVersion> = {}) {
  await install(current);
  await f.versions.setCurrent({ version: current, ...extra });
  await f.notices.write("agy", oldNotice);
}

async function job(cliVersion: string) {
  const id = newJobId();
  const store = new JobStore(f.home);
  await store.create(
    {
      id,
      cliVersion,
      provider: "gemini",
      cwd: f.home,
      model: null,
      thinking: null,
      mode: "sandbox",
      systemPrompt: null,
      title: null,
      createdAt: new Date().toISOString(),
      grants: { domains: [], folders: [] },
    },
    "작업",
  );
  return id;
}

function failCandidate(control: SelftestReport, candidate = missing) {
  f.test.mockResolvedValueOnce(candidate).mockResolvedValueOnce(control);
}

describe("§2 배포 목록", () => {
  it.each([
    { version: "../1" },
    { version: "v1" },
    { version: "1/2" },
    { url: "http://example.org/agy" },
    { sha512: "0".repeat(127) },
    { sha512: "z".repeat(128) },
  ])("잘못된 %j 거절", async (bad) => {
    await expect(fetchRelease(async () => Response.json({ ...release, ...bad }))).rejects.toThrow();
  });

  it("목록 HTTP 오류는 본문이 정상이어도 거절", async () => {
    await expect(
      fetchRelease(async () => Response.json(release, { status: 503 })),
    ).rejects.toThrow();
  });
});

describe("§3 업데이트", () => {
  it("busy 동안 목록, 시험, 현재 버전과 알림을 건드리지 않는다", async () => {
    await seed();
    let concurrent: string | undefined;
    f.test.mockImplementationOnce(async () => {
      const second = fixture(f.home);
      concurrent = await second.run();
      expect(second.fetcher).not.toHaveBeenCalled();
      expect(second.test).not.toHaveBeenCalled();
      expect(await second.versions.current()).toEqual({ version: current });
      expect(await second.notice()).toEqual(oldNotice);
      return pass;
    });
    expect(await f.run()).toBe("updated");
    expect(concurrent).toBe("busy");
  });

  it("up_to_date면 시험을 건너뛰고 알림을 지운다", async () => {
    await seed();
    f.manifest.version = current;
    expect(await f.run()).toBe("up_to_date");
    expect(f.download).not.toHaveBeenCalled();
    expect(f.test).not.toHaveBeenCalled();
    expect(await f.notices.list()).toEqual([]);
  });

  it("해시 대소문자를 무시하고 시험이 끝난 뒤에만 교체한다", async () => {
    await seed();
    f.test.mockImplementationOnce(async (version) => {
      expect(version).toBe(next);
      expect(await readFile(f.versions.exePath(version), "utf8")).toBe(binary);
      expect(await f.versions.current()).toEqual({ version: current });
      return pass;
    });
    expect(await f.run()).toBe("updated");
    expect(f.test.mock.calls).toEqual([[next]]);
    expect(await f.versions.current()).toEqual({ version: next, previous: current });
    expect(await f.notices.list()).toEqual([]);
  });

  it("현재, 직전, 잠긴 작업 버전만 남기고 잠금이 풀리면 정리한다", async () => {
    await seed({ previous });
    const active = "1.2.0";
    const idle = "1.3.0";
    for (const v of [previous, active, idle]) await install(v);
    await job(idle);
    const lock = await locks.acquireLock(await job(active));
    expect(lock).not.toBeNull();
    try {
      expect(await f.run()).toBe("updated");
      for (const v of [current, next, active]) expect(await f.versions.has(v)).toBe(true);
      for (const v of [previous, idle]) expect(await f.versions.has(v)).toBe(false);
    } finally {
      await lock?.release();
    }
    f.manifest.version = "1.7.0";
    expect(await f.run()).toBe("updated");
    expect(await f.versions.has(active)).toBe(false);
    expect(await f.versions.has(next)).toBe(true);
  });

  it("배포자가 낮춘 버전도 시험 후 따른다", async () => {
    await seed();
    f.manifest.version = previous;
    expect(await f.run()).toBe("updated");
    expect(f.test.mock.calls).toEqual([[previous]]);
    expect(await f.versions.current()).toEqual({ version: previous, previous: current });
  });

  it.each(["직전", "잠긴 작업"])("되돌린 배포가 거절돼도 %s 버전은 남긴다", async (kind) => {
    await seed({ previous });
    const rollback = kind === "직전" ? previous : "1.3.0";
    await install(rollback);
    const lock = kind === "직전" ? undefined : await locks.acquireLock(await job(rollback));
    expect(lock).not.toBeNull();
    try {
      f.manifest.version = rollback;
      failCandidate(pass);
      expect(await f.run()).toBe("rejected");
      expect(await f.versions.current()).toEqual({ version: current, previous });
      expect(await f.versions.has(rollback)).toBe(true);
    } finally {
      await lock?.release();
    }
  });

  it("대조군 통과 시 새 버전을 지우고 거절 사유를 남긴다. retry만 다시 받는다", async () => {
    await seed({ blocked: "이전 격리 실패" });
    failCandidate(pass);
    expect(await f.run()).toBe("rejected");
    expect(f.test.mock.calls).toEqual([[next], [current]]);
    expect(await f.versions.current()).toEqual({ version: current });
    expect(await f.versions.has(current)).toBe(true);
    expect(await readdir(f.versions.dir)).not.toContain(next);
    expect(await f.rejected()).toMatchObject({
      version: next,
      problems: missing.problems,
      at: expect.any(String),
    });
    const message = (await f.notice())?.message;
    expect(message).toContain(next);
    expect(await f.run()).toBe("rejected");
    expect((await f.notice())?.message).toBe(message);
    expect(f.download).toHaveBeenCalledTimes(1);
    expect(f.test).toHaveBeenCalledTimes(2);
    expect(await f.run(true)).toBe("updated");
    expect(f.download).toHaveBeenCalledTimes(2);
    expect(f.test.mock.calls).toEqual([[next], [current], [next]]);
    expect(await f.notices.list()).toEqual([]);
  });

  it("둘 다 일시 실패하면 파일을 남기고 다음 실행에서 다시 시험한다", async () => {
    await seed();
    failCandidate(missing);
    expect(await f.run()).toBe("inconclusive");
    expect(await f.versions.current()).toEqual({ version: current });
    expect(await f.versions.has(next)).toBe(true);
    expect(await readdir(f.versions.dir)).not.toContain("rejected.json");
    expect((await f.notice())?.message).toMatch(/\S/);
    expect(await f.run()).toBe("updated");
    expect(f.test.mock.calls).toEqual([[next], [current], [next]]);
  });

  it("retry가 inconclusive이면 과거 거절과 무관하게 다음 실행에서 재시험한다", async () => {
    await seed();
    failCandidate(pass);
    expect(await f.run()).toBe("rejected");
    failCandidate(missing);
    expect(await f.run(true)).toBe("inconclusive");
    expect(await f.run()).toBe("updated");
    expect(f.test.mock.calls).toEqual([[next], [current], [next], [current], [next]]);
  });

  it("쓰던 버전의 breach는 새 일을 막고 재시험 통과 후 푼다", async () => {
    await seed();
    failCandidate(breach);
    expect(await f.run()).toBe("rejected");
    const blocked = (await f.versions.current())?.blocked;
    expect(blocked).toMatch(/\S/);
    const driver = new AgyDriver(f.home);
    expect(await driver.check()).toMatchObject({
      ok: false,
      reason: expect.stringContaining(blocked ?? ""),
    });
    f.manifest.version = current;
    expect(await f.run()).toBe("updated");
    expect(f.test.mock.calls).toEqual([[next], [current], [current]]);
    expect(await f.versions.current()).toEqual({ version: current });
    expect(await driver.check()).toEqual({ ok: true, version: current });
  });

  it("새 버전만 breach이고 대조군은 일시 실패하면 새 버전만 거절한다", async () => {
    await seed();
    failCandidate(missing, breach);
    expect(await f.run()).toBe("rejected");
    expect(f.test.mock.calls).toEqual([[next], [current]]);
    expect(await f.versions.current()).toEqual({ version: current });
    expect(await f.rejected()).toMatchObject({ version: next, problems: breach.problems });
  });

  it("첫 설치 실패는 린을 쓸 수 없다고 알린다", async () => {
    f.test.mockResolvedValue(missing);
    expect(await f.run()).toBe("rejected");
    expect(f.test.mock.calls).toEqual([[next]]);
    expect(await f.versions.current()).toBeNull();
    expect((await f.notice())?.message).toMatch(/린.*(없|못|불가|중단)/);
  });

  it.each(["목록 형식", "목록 HTTP", "내려받기 HTTP", "해시 불일치"])(
    "%s 실패 후 상태 보존과 회복",
    async (kind) => {
      await seed({ previous });
      const before = await readdir(f.versions.dir);
      if (kind === "목록 형식") f.fetcher.mockResolvedValueOnce(Response.json({ version: next }));
      if (kind === "목록 HTTP")
        f.fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
      if (kind === "내려받기 HTTP")
        f.download.mockReturnValueOnce(new Response(binary, { status: 404 }));
      if (kind === "해시 불일치") f.download.mockReturnValueOnce(new Response("손상"));
      await expect(f.run()).rejects.toThrow();
      expect(f.test).not.toHaveBeenCalled();
      expect(await f.versions.current()).toEqual({ version: current, previous });
      expect((await readdir(f.versions.dir)).sort()).toEqual(before.sort());
      const record = await f.notice();
      expect(record).toMatchObject({ ...oldNotice, lastError: expect.stringMatching(/\S/) });
      expect(record?.lastError).not.toBe(oldNotice.lastError);
      expect(await f.run()).toBe("updated");
      expect(await f.notice()).toMatchObject({ message: null, lastError: null });
    },
  );
});
