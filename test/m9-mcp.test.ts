import { mkdir, realpath, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, parse } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ApprovalDecision } from "../src/engine/local/driver.js";
import type { PendingApproval } from "../src/engine/types.js";
import { approvalView, sensitiveRequestReason } from "../src/mcp/approvals.js";
import { NETWORK_OUTPUT, SERVER_INSTRUCTIONS } from "../src/mcp/instructions.js";
import { createServer } from "../src/mcp/server.js";
import { FakeClock, FakeEngine } from "./fake-engine.js";
import { connectTools, temporaryDir } from "./m2-fixtures.js";
import {
  closeWorlds,
  commandRequest,
  done,
  fileRequest,
  pendingApproval,
  world,
} from "./m9-fixtures.js";

afterEach(closeWorlds);

const view = (approval: PendingApproval) => ({
  request_id: approval.id,
  kind: approval.kind,
  command: approval.command,
  cwd: approval.cwd,
  files: approval.files,
  host: approval.host,
  reason: approval.reason,
  requested_at: approval.requestedAt,
  expires_at: approval.expiresAt,
});

/** 응답에서 지휘자에게 하는 말. 칸 이름은 정해지지 않아 식별자 칸을 뺀 글자를 모은다 */
function sentences(data: Record<string, unknown> | undefined): string {
  const known = new Set(["job_id", "request_id", "decision", "state", "applied", "approvals"]);
  return Object.entries(data ?? {})
    .filter(([key]) => !known.has(key))
    .flatMap(([, value]) => [value].flat())
    .filter((value) => typeof value === "string")
    .join("\n");
}

const FINDINGS = "```findings\n[]\n```";
// 로그인 정보와 상관없는 곳. 임시 폴더는 PC에 따라 민감 폴더 안일 수 있다.
const plainFile = join(parse(process.cwd()).root, "vc-m9-project", "a.txt");
const secretFile = join(homedir(), ".ssh", "authorized_keys");

describe("approval view", () => {
  it("shows every field of the request and nothing is cut", () => {
    const approval = pendingApproval({
      ...commandRequest,
      command: `echo ${"x".repeat(9000)} && del important`,
      host: "registry.npmjs.org",
    });
    expect(approvalView(approval)).toEqual(view(approval));
  });

  it("flags a file change that touches a credential folder, among others", async () => {
    const home = join(await realpath(await temporaryDir()), "user");
    const request = fileRequest(plainFile, join(home, ".ssh", "config"));
    expect(await sensitiveRequestReason(request, home)).toEqual(expect.stringMatching(/\S/));
    expect(await sensitiveRequestReason(fileRequest(plainFile), home)).toBeNull();
    expect(await sensitiveRequestReason(commandRequest, home)).toBeNull();
  });

  it("flags a file reached through a link into a credential folder", async () => {
    const root = await realpath(await temporaryDir());
    const home = join(root, "user");
    const project = join(root, "project");
    await mkdir(join(home, ".ssh"), { recursive: true });
    await mkdir(project);
    const link = join(project, "keys");
    await symlink(join(home, ".ssh"), link, process.platform === "win32" ? "junction" : "dir");
    const request = fileRequest(join(link, "new_key"));
    expect(await sensitiveRequestReason(request, home)).not.toBeNull();
  });
});

async function tools() {
  const engine = new FakeEngine();
  engine.providers.add("gemini");
  const companyHome = await temporaryDir();
  const clock = new FakeClock();
  const call = await connectTools(engine, {
    companyHome,
    clock,
    waitPollMs: 250,
    waitMaxSeconds: 3,
  });
  const start = async () =>
    (
      await engine.start({
        provider: "codex",
        prompt: "일",
        cwd: process.cwd(),
        network: { domains: [] },
      })
    ).jobId;
  return { engine, call, start, clock };
}

describe("approve with a request", () => {
  let f: Awaited<ReturnType<typeof tools>>;
  let job_id: string;
  const command = pendingApproval(commandRequest, "req-aaaaaaaa");
  const other = pendingApproval({ ...commandRequest, command: "git push" }, "req-bbbbbbbb");

  beforeEach(async () => {
    f = await tools();
    job_id = await f.start();
    f.engine.ask(job_id, [command, other]);
  });

  it("answers one request and returns the ones still waiting", async () => {
    const response = await f.call("approve", {
      job_id,
      request_id: "req-aaaaaaaa",
      decision: "allow",
    });
    expect(response).toMatchObject({
      isError: false,
      data: {
        job_id,
        request_id: "req-aaaaaaaa",
        applied: true,
        decision: "allow",
        state: "needs_permission",
      },
    });
    expect(response.data?.approvals).toEqual([view(other)]);
    // 답한 뒤에는 같은 job_id로 다시 wait를 부르라고 알려야 한다.
    expect(sentences(response.data)).toContain("wait");
    expect(f.engine.answerCalls).toEqual([
      { jobId: job_id, answer: { requestId: "req-aaaaaaaa", decision: "allow", reason: null } },
    ]);
    expect(f.engine.grantCalls).toEqual([]);
  });

  it.each([
    ["웹 페이지를 읽는 명령입니다", "웹 페이지를 읽는 명령입니다"],
    [undefined, null],
  ])("denies with text %s as the reason", async (text, reason) => {
    const response = await f.call("approve", {
      job_id,
      request_id: "req-aaaaaaaa",
      decision: "deny",
      ...(text ? { text } : {}),
    });
    expect(response.isError).toBe(false);
    expect(f.engine.answerCalls).toEqual([
      { jobId: job_id, answer: { requestId: "req-aaaaaaaa", decision: "deny", reason } },
    ]);
  });

  it.each([
    ["request_id만", { request_id: "req-aaaaaaaa" }],
    ["decision만", { decision: "allow" }],
    ["folders와 함께", { request_id: "req-aaaaaaaa", decision: "allow", folders: "FOLDERS" }],
    ["domains와 함께", { request_id: "req-aaaaaaaa", decision: "allow", domains: ["a.org"] }],
    ["decision과 domains", { decision: "deny", domains: ["a.org"] }],
    ["request_id와 domains", { request_id: "req-aaaaaaaa", domains: ["a.org"] }],
    ["allow와 text", { request_id: "req-aaaaaaaa", decision: "allow", text: "그리고 더" }],
  ])("rejects %s without answering or opening anything", async (_name, input) => {
    const args: Record<string, unknown> = { job_id, ...input };
    if (args.folders === "FOLDERS") args.folders = [{ path: process.cwd(), access: "read" }];
    expect(await f.call("approve", args)).toMatchObject({
      isError: true,
      data: { error: "invalid_input" },
    });
    expect(f.engine.answerCalls).toEqual([]);
    expect(f.engine.grantCalls).toEqual([]);
  });

  it("says how to send both kinds and instructions separately", async () => {
    const request = { job_id, request_id: "req-aaaaaaaa", decision: "allow" };
    const both = await f.call("approve", { ...request, domains: ["a.org"] });
    expect(both.data?.message).toContain("따로");
    const withText = await f.call("approve", { ...request, text: "더" });
    expect(withText.data?.message).toContain("steer");
  });

  it("does not accept a decision other than allow or deny", async () => {
    const response = await f.call("approve", {
      job_id,
      request_id: "req-aaaaaaaa",
      decision: "always",
    });
    expect(response.isError).toBe(true);
    expect(f.engine.answerCalls).toEqual([]);
  });

  it("needs Haru's confirmation to allow a change to credential files", async () => {
    const secret = pendingApproval(fileRequest(plainFile, secretFile), "req-cccccccc");
    f.engine.ask(job_id, [secret]);
    const request = { job_id, request_id: secret.id, decision: "allow" };
    for (const extra of [{}, { confirmed_by_user: false }]) {
      expect(await f.call("approve", { ...request, ...extra })).toMatchObject({
        isError: true,
        data: { error: "confirmation_required" },
      });
    }
    expect(f.engine.answerCalls).toEqual([]);
    expect(await f.call("approve", { ...request, confirmed_by_user: true })).toMatchObject({
      isError: false,
      data: { request_id: secret.id, decision: "allow" },
    });
    expect(f.engine.answerCalls).toHaveLength(1);
  });

  it("denies a change to credential files without asking", async () => {
    const secret = pendingApproval(fileRequest(secretFile), "req-cccccccc");
    f.engine.ask(job_id, [secret]);
    expect(
      await f.call("approve", { job_id, request_id: secret.id, decision: "deny" }),
    ).toMatchObject({ isError: false });
    expect(f.engine.answerCalls).toHaveLength(1);
  });

  it("allows ordinary files and does not filter commands by their words", async () => {
    const plain = pendingApproval(fileRequest(plainFile), "req-dddddddd");
    const cat = pendingApproval(
      { ...commandRequest, command: `type "${secretFile}"` },
      "req-eeeeeeee",
    );
    f.engine.ask(job_id, [plain, cat]);
    for (const { id } of [plain, cat]) {
      expect(await f.call("approve", { job_id, request_id: id, decision: "allow" })).toMatchObject({
        isError: false,
      });
    }
    expect(f.engine.answerCalls).toHaveLength(2);
  });
});

describe("approve when the answer was not the one used", () => {
  async function answered(outcome: { applied: boolean; decision: "allow" | "deny" | null }) {
    const f = await tools();
    const job_id = await f.start();
    f.engine.ask(job_id, [pendingApproval()]);
    vi.spyOn(f.engine, "answer").mockResolvedValue({
      ...outcome,
      state: "running",
      approvals: [],
    });
    return f.call("approve", { job_id, request_id: "req-1a2b3c4d", decision: "deny" });
  }

  it.each(["allow", null] as const)(
    "reports applied false with the real decision %s and says what happened",
    async (decision) => {
      const response = await answered({ applied: false, decision });
      expect(response.isError).toBe(false);
      expect(response.data).toMatchObject({ applied: false, decision });
      const applied = await answered({ applied: true, decision: "deny" });
      const told = sentences(response.data);
      expect(told).toMatch(/[가-힣]/);
      expect(told).not.toBe(sentences(applied.data));
    },
  );
});

describe("approvals shown by wait, gather and status", () => {
  const approval = pendingApproval();

  it("status always has approvals", async () => {
    const f = await tools();
    const job_id = await f.start();
    expect((await f.call("status", { job_id })).data?.approvals).toEqual([]);
    f.engine.ask(job_id, [approval]);
    expect((await f.call("status", { job_id })).data).toMatchObject({
      state: "needs_permission",
      approvals: [view(approval)],
    });
  });

  it("wait returns the request at once", async () => {
    const f = await tools();
    const waiting = await f.start();
    const running = await f.start();
    f.engine.ask(waiting, [approval]);
    const response = await f.call("wait", { job_ids: [waiting, running] });
    expect(response.data?.needs_attention).toEqual([
      { job_id: waiting, state: "needs_permission", approvals: [view(approval)] },
    ]);
    expect(f.clock.now()).toBe(0);
  });

  it("wait fills the request when only result reports needs_permission", async () => {
    const f = await tools();
    const job_id = await f.start();
    f.engine.ask(job_id, [approval]);
    const real = f.engine.status.bind(f.engine);
    vi.spyOn(f.engine, "status").mockImplementationOnce(async (id) => ({
      ...(await real(id)),
      state: "done",
      approvals: [],
    }));
    const response = await f.call("wait", { job_ids: [job_id] });
    expect(response.data?.finished).toEqual([]);
    expect(response.data?.needs_attention).toEqual([
      { job_id, state: "needs_permission", approvals: [view(approval)] },
    ]);
  });

  it("gather keeps waiting for the others, then shows the request", async () => {
    const f = await tools();
    const waiting = await f.start();
    const running = await f.start();
    f.engine.ask(waiting, [approval]);
    f.clock.at(500, () => f.engine.finish(running, FINDINGS));
    const response = await f.call("gather", { job_ids: [waiting, running] });
    expect(response.data?.needs_attention).toEqual([
      { job_id: waiting, state: "needs_permission", approvals: [view(approval)] },
    ]);
    expect(f.clock.now()).toBe(500);
  });
});

describe("approval from the tools to the worker", () => {
  it("lets a second server answer and the first one collect the result", async () => {
    const w = await world();
    const decisions: ApprovalDecision[] = [];
    w.driver.runTurn.mockImplementationOnce(async (input) => {
      decisions.push(await input.requestApproval(commandRequest));
      return done;
    });
    const companyHome = w.store.home;
    const options = { companyHome, waitPollMs: 10, waitMaxSeconds: 4 };
    const first = await connectTools(w.engine, options);
    const second = await connectTools(w.server(vi.fn()), options);
    const job_id = await w.start();
    const waited = await first("wait", { job_ids: [job_id] });
    expect(waited.data?.needs_attention).toEqual([
      {
        job_id,
        state: "needs_permission",
        approvals: [expect.objectContaining({ command: commandRequest.command })],
      },
    ]);
    const attention = (waited.data?.needs_attention ?? []) as {
      approvals: { request_id: string }[];
    }[];
    const request_id = attention[0]?.approvals[0]?.request_id;
    expect(
      await second("approve", { job_id, request_id, decision: "deny", text: "설치 금지" }),
    ).toMatchObject({
      isError: false,
      data: { job_id, request_id, applied: true, decision: "deny", approvals: [] },
    });
    await w.finished();
    expect(decisions).toEqual([{ decision: "deny", reason: "설치 금지" }]);
    expect((await first("wait", { job_ids: [job_id] })).data?.finished).toMatchObject([
      {
        job_id,
        state: "done",
        refusals: [{ kind: "command", target: commandRequest.command, reason: "설치 금지" }],
      },
    ]);
  });
});

describe("old Paseo IDs through the tools", () => {
  const id = "3f2a9c1e-7b4d-4f3a-9c2e-1a2b3c4d5e6f";
  const message = `작업 "${id}"는 Paseo로 맡긴 옛 작업이라 볼 수 없습니다. 같은 일을 새로 맡기세요.`;

  it.each([
    ["status", { job_id: id }],
    ["result", { job_id: id }],
    ["steer", { job_id: id, text: "추가" }],
    ["cancel", { job_id: id }],
    ["wait", { job_ids: [id] }],
    ["gather", { job_ids: [id] }],
    ["approve", { job_id: id, request_id: "req-1a2b3c4d", decision: "allow" }],
  ])("%s explains that the job is old", async (name, args) => {
    const w = await world();
    const call = await connectTools(w.engine, { companyHome: w.store.home, waitMaxSeconds: 1 });
    const response = await call(name, args);
    expect(response).toMatchObject({ isError: true, data: { error: "job_not_found" } });
    expect(response.data?.message).toContain(message);
  });
});

describe("tool text", () => {
  async function client() {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const companyHome = await temporaryDir();
    await createServer(new FakeEngine(), { companyHome }).connect(serverSide);
    const connected = new Client({ name: "m9-test", version: "0.0.0" });
    onTestFinished(() => connected.close());
    await connected.connect(clientSide);
    return connected;
  }

  it("is version 0.9.0 and no longer sends the conductor to Paseo", async () => {
    const c = await client();
    expect(c.getServerVersion()?.version).toBe("0.9.0");
    const { tools: list } = await c.listTools();
    for (const text of [SERVER_INSTRUCTIONS, NETWORK_OUTPUT, JSON.stringify(list)]) {
      expect(text).not.toMatch(/paseo/i);
    }
  });

  it("writes the five things to ask Haru first into the approve description", async () => {
    const { tools: list } = await (await client()).listTools();
    const description = list.find(({ name }) => name === "approve")?.description ?? "";
    // 안내문과 같은 상수를 쓰므로 안내문의 다섯 줄이 그대로 들어 있다.
    const five = [...SERVER_INSTRUCTIONS.matchAll(/^[1-5]\. (.+)$/gm)].map(([, line]) => line);
    expect(five).toHaveLength(5);
    expect(five[4]).toContain("관리자 권한");
    for (const line of five) expect(description).toContain(line);
    expect(description).toContain("winget");
    expect(description).toContain("npm i -g");
  });

  it("says to call wait again after answering a request", async () => {
    const { tools: list } = await (await client()).listTools();
    const description = list.find(({ name }) => name === "wait")?.description ?? "";
    expect(description).toContain("approve");
    expect(description).toMatch(/같은 (job_id|ID|작업 ID)/);
  });

  it("describes approve as answering requests, not only for gemini", async () => {
    const { tools: list } = await (await client()).listTools();
    const approve = list.find(({ name }) => name === "approve");
    const inputs = Object.keys(approve?.inputSchema.properties ?? {});
    expect(inputs).toEqual(expect.arrayContaining(["request_id", "decision"]));
    expect(JSON.stringify(approve)).not.toContain("codex와 claude 작업에는 쓸 수 없");
    expect(JSON.stringify(approve)).not.toContain("끝난 gemini 작업의 ID");
  });
});
