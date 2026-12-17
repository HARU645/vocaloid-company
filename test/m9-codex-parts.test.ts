// 프로세스 없이 볼 수 있는 부분: JSON-RPC, 승인 변환, 알림 기록.
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { toApprovalRequest, toReply } from "../src/engine/local/codex/approvals.js";
import type { FileChange } from "../src/engine/local/codex/protocol.js";
import { METHOD_NOT_FOUND, RpcClient, RpcError } from "../src/engine/local/codex/rpc.js";
import { TurnEvents } from "../src/engine/local/codex/turn-events.js";

function connect(
  onRequest: (method: string, params: unknown) => Promise<unknown> = async () => ({}),
) {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = "";
  output.on("data", (chunk) => {
    written += chunk;
  });
  const notifications: [string, unknown][] = [];
  const raw: string[] = [];
  const client = new RpcClient({
    input,
    output,
    onNotification: (method, params) => notifications.push([method, params]),
    onRequest,
    onRaw: (line) => raw.push(line),
  });
  const sent = () =>
    written
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const receive = (message: object) => input.write(`${JSON.stringify(message)}\n`);
  const nth = async (index: number) =>
    vi.waitFor(() => {
      const message = sent()[index];
      if (!message) throw new Error("아직 보내지 않음");
      return message;
    });
  return { client, input, sent, receive, nth, notifications, raw };
}

describe("RpcClient", () => {
  it("같은 번호의 서버 요청은 우리 요청의 답이 아니다", async () => {
    const rpc = connect(async () => ({ decision: "decline" }));
    let settled = false;
    const request = rpc.client.request("turn/start", {}).then((value) => {
      settled = true;
      return value;
    });
    const { id } = await rpc.nth(0);
    rpc.receive({ id, method: "item/commandExecution/requestApproval", params: {} });
    expect(await rpc.nth(1)).toMatchObject({ id, result: { decision: "decline" } });
    expect(settled).toBe(false);
    rpc.receive({ id, result: { ok: 1 } });
    expect(await request).toEqual({ ok: 1 });
  });

  it("조각나거나 붙어 온 줄을 읽고, 한글이 중간에서 잘려도 깨지 않는다", async () => {
    const rpc = connect();
    const bytes = Buffer.from(
      `${JSON.stringify({ method: "a", params: { text: "한글 이유" } })}\n${JSON.stringify({ method: "b", params: {} })}\n`,
    );
    const cut = bytes.indexOf(Buffer.from("한")) + 1;
    rpc.input.write(bytes.subarray(0, cut));
    await new Promise(setImmediate);
    rpc.input.write(bytes.subarray(cut));
    await vi.waitFor(() =>
      expect(rpc.notifications).toEqual([
        ["a", { text: "한글 이유" }],
        ["b", {}],
      ]),
    );
  });

  it("읽지 못한 줄은 원문만 남기고 계속한다", async () => {
    const rpc = connect();
    rpc.input.write("WARNING: not json\n");
    rpc.receive({ method: "next", params: {} });
    await vi.waitFor(() => expect(rpc.notifications).toEqual([["next", {}]]));
    expect(rpc.raw).toContain("WARNING: not json");
  });

  it("오류 응답은 RpcError다", async () => {
    const rpc = connect();
    const request = rpc.client.request("thread/resume", {});
    const { id } = await rpc.nth(0);
    rpc.receive({ id, error: { code: -32600, message: "no rollout found" } });
    const error = await request.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ code: -32600, message: "no rollout found" });
  });

  it("처리하다 RpcError를 던지면 같은 코드의 오류로 답한다", async () => {
    const rpc = connect(async () => {
      throw new RpcError(METHOD_NOT_FOUND, "unknown");
    });
    rpc.receive({ id: 0, method: "item/permissions/requestApproval", params: {} });
    const reply = await rpc.nth(0);
    expect(reply).toMatchObject({ id: 0, error: { code: -32601 } });
    expect(reply).not.toHaveProperty("result");
  });

  it.each(["close", "end"] as const)("%s 때 기다리던 요청이 일반 Error로 실패한다", async (how) => {
    const rpc = connect();
    const failed = rpc.client.request("turn/steer", {}).catch((e: unknown) => e);
    await rpc.nth(0);
    if (how === "close") {
      rpc.client.close(new Error("끝"));
      rpc.client.close(new Error("또"));
    } else rpc.input.end();
    const error = await failed;
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RpcError);
  });
});

describe("승인 요청 변환", () => {
  const none = () => [];
  const params = { threadId: "t", turnId: "u", itemId: "i" };

  it("네트워크 요청의 host와 긴 명령 전체를 옮긴다", () => {
    const command = `curl https://example.org/${"a".repeat(5000)} && whoami`;
    expect(
      toApprovalRequest(
        "item/commandExecution/requestApproval",
        {
          ...params,
          command,
          cwd: "D:\\p",
          networkApprovalContext: { host: "example.org" },
        },
        none,
      ),
    ).toEqual({
      kind: "command",
      command,
      cwd: "D:\\p",
      files: [],
      host: "example.org",
      reason: null,
    });
  });

  it("파일 요청은 자기 itemId의 파일만 담는다", () => {
    const files: Record<string, FileChange[]> = {
      i: [{ path: "/a", kind: { type: "update" } }],
      other: [{ path: "/b", kind: { type: "add" } }],
    };
    expect(
      toApprovalRequest(
        "item/fileChange/requestApproval",
        { ...params, reason: "밖에 씀" },
        (id) => files[id] ?? [],
      ),
    ).toEqual({
      kind: "file_change",
      command: null,
      cwd: null,
      files: [{ path: "/a", change: "update" }],
      host: null,
      reason: "밖에 씀",
    });
  });

  it("이동은 원래 경로의 delete와 목적지의 add다. 모르는 종류는 update다", () => {
    const files = [
      { path: "/a", kind: { type: "update", move_path: "/b" } },
      { path: "/c", kind: { type: "update", move_path: null } },
      { path: "/d", kind: { type: "chmod" } },
    ] as unknown as FileChange[];
    expect(
      toApprovalRequest("item/fileChange/requestApproval", params, () => files)?.files,
    ).toEqual([
      { path: "/a", change: "delete" },
      { path: "/b", change: "add" },
      { path: "/c", change: "update" },
      { path: "/d", change: "update" },
    ]);
  });

  it("모르는 요청은 null이다", () => {
    expect(toApprovalRequest("item/permissions/requestApproval", params, none)).toBeNull();
    expect(toApprovalRequest("item/tool/call", params, none)).toBeNull();
  });

  it("허용만 accept다. 요청 하나에만 적용되는 답을 쓴다", () => {
    expect(toReply({ decision: "allow" })).toEqual({ decision: "accept" });
    expect(toReply({ decision: "deny", reason: "x" })).toEqual({ decision: "decline" });
    expect(toReply({ decision: "aborted" })).toEqual({ decision: "cancel" });
  });
});

describe("TurnEvents", () => {
  const events = () => new TurnEvents("thr-1", () => "2026-12-17T00:00:00.000Z");
  const send = (target: TurnEvents, method: string, item: object, threadId = "thr-1") =>
    target.accept(method, { threadId, turnId: "turn-1", item });

  it("도구 호출은 모든 스레드에서 세고, 말과 생각은 세지 않는다", () => {
    const target = events();
    const types = ["commandExecution", "fileChange", "webSearch", "imageView", "mcpToolCall"];
    for (const [index, type] of types.entries()) {
      send(target, "item/started", { type, id: type, changes: [] }, index % 2 ? "child" : "thr-1");
    }
    for (const type of ["agentMessage", "reasoning", "userMessage", "plan"]) {
      send(target, "item/started", { type, id: type, text: "", phase: null });
    }
    expect(target.progress).toEqual({
      toolCalls: 5,
      lastTool: "mcpToolCall",
      lastActivityAt: "2026-12-17T00:00:00.000Z",
    });
  });

  it("성공한 fileChange만 edited에 넣고 하위 에이전트 것도 넣는다", () => {
    const target = events();
    for (const [name, status, threadId] of [
      ["a", "completed", "thr-1"],
      ["b", "declined", "thr-1"],
      ["c", "failed", "thr-1"],
      ["d", "completed", "child"],
    ] as const) {
      send(
        target,
        "item/completed",
        {
          type: "fileChange",
          id: name,
          status,
          changes: [{ path: resolve(name), kind: { type: "add" } }],
        },
        threadId,
      );
    }
    expect([...target.edited].sort()).toEqual([resolve("a"), resolve("d")]);
  });

  it("우리 턴이 끝났을 때만 completed를 채운다", () => {
    const target = events();
    const turn = { id: "turn-1", status: "completed", items: [], error: null };
    target.accept("turn/completed", { threadId: "child", turn });
    expect(target.completed).toBeNull();
    expect(target.finish("stderr 내용")).toMatchObject({ state: "failed" });
    target.accept("turn/completed", { threadId: "thr-1", turn });
    expect(target.completed).not.toBeNull();
  });
});
