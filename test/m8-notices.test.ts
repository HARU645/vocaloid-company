import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { NoticeStore } from "../src/notices.js";
import { FakeEngine } from "./fake-engine.js";
import { connectTools, temporaryDir } from "./m2-fixtures.js";

const message = "린 업데이트 시험 실패";
const lastError = "목록 서버 연결 실패";
const week = 7 * 24 * 60 * 60 * 1000;
let companyHome: string;
let notices: NoticeStore;

beforeEach(async () => {
  companyHome = await temporaryDir();
  notices = new NoticeStore(companyHome);
});

describe("§5 알림", () => {
  it("한 번도 확인하지 않았거나 최근에 정상 확인했으면 알림이 없다", async () => {
    expect(await notices.list()).toEqual([]);
    await notices.write("agy", {
      message: null,
      checkedAt: new Date().toISOString(),
      lastError: null,
    });
    expect(await notices.list()).toEqual([]);
  });

  it("7일 직전에는 message만, 7일부터는 확인 중단과 마지막 오류도 알린다", async () => {
    const now = Date.now();
    await notices.write("agy", { message, checkedAt: new Date(now).toISOString(), lastError });
    expect(await notices.list(now + week - 1)).toEqual([message]);
    const alerts = await notices.list(now + week);
    expect(alerts).toContain(message);
    expect(alerts.join(" ")).toContain(lastError);
    expect(alerts.join(" ")).toMatch(/확인|업데이트.*(중단|멈|지났)/);
  });

  it("message와 오류가 없어도 7일이 지나면 확인 중단을 알린다", async () => {
    await notices.write("agy", {
      message: null,
      checkedAt: new Date(0).toISOString(),
      lastError: null,
    });
    expect(await notices.list(week + 1)).toEqual([expect.stringMatching(/확인|업데이트/)]);
  });
});

describe("§5 MCP 응답", () => {
  const task = { cwd: process.cwd(), prompt: "검토" };
  const worker = { provider: "claude" };
  const assign = { ...task, ...worker };
  it.each([
    ["roles", {}],
    ["assign", assign],
    ["assign_many", { items: [assign] }],
    ["assign_same", { ...task, workers: [worker, worker] }],
  ] as const)("%s는 알림이 있을 때만 notices를 넣는다", async (name, args) => {
    const call = await connectTools(new FakeEngine(), { companyHome, rolesDir: companyHome });
    const first = await call(name, args);
    expect(first.isError).toBe(false);
    expect(first.data).not.toHaveProperty("notices");
    const record = { message, checkedAt: new Date().toISOString(), lastError: null };
    await notices.write("agy", record);
    expect(await call(name, args)).toMatchObject({ isError: false, data: { notices: [message] } });
    await notices.write("agy", { ...record, message: null });
    const cleared = await call(name, args);
    expect(cleared.isError).toBe(false);
    expect(cleared.data).not.toHaveProperty("notices");
  });

  it("깨진 알림 파일이 있어도 일을 맡긴다", async () => {
    const engine = new FakeEngine();
    await mkdir(join(companyHome, "notices"));
    await writeFile(join(companyHome, "notices", "agy.json"), "{");
    const call = await connectTools(engine, { companyHome, rolesDir: companyHome });
    const result = await call("assign", assign);
    expect(result.isError).toBe(false);
    expect(result.data?.job_id).toBe("job-1");
    expect(engine.jobs.size).toBe(1);
  });
});
