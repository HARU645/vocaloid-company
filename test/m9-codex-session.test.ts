// M9 명세 6절의 턴, 승인, 지시, 결과, 중단. 가짜 app-server를 실제 프로세스로 띄운다.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ApprovalDecision, TurnInput } from "../src/engine/local/driver.js";
import {
  codexWorld,
  done,
  expectGone,
  message,
  noGrants,
  turnHarness,
} from "./m9-codex-fixtures.js";

const thread = { threadId: "thr-1", turnId: "turn-1" };
const commandRequest = (
  id: number,
  command: string | null = "npm install",
  extra: object = {},
) => ({
  request: "item/commandExecution/requestApproval",
  id,
  params: {
    ...thread,
    itemId: `exec-${id}`,
    command,
    cwd: "D:\\proj",
    reason: "패키지 설치",
    ...extra,
  },
});
const answer = [message("끝냈습니다"), done];

type World = Awaited<ReturnType<typeof codexWorld>>;

async function run(scenario: object, overrides: Partial<TurnInput> = {}, world?: World) {
  const w = world ?? (await codexWorld());
  await w.scenario(scenario);
  const harness = turnHarness(w.job, overrides);
  const outcome = await w.driver.runTurn(harness.input);
  return { world: w, ...harness, outcome };
}

describe("Codex 턴", { timeout: 20_000 }, () => {
  it("새 대화를 열고 잠금 설정과 지시를 보낸 뒤 답변을 돌려준다", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("OPENAI_API_KEY", "sk-parent");
    vi.stubEnv("CODEX_HOME", "C:\\someone\\.codex");
    const { world, outcome, seen } = await run({ steps: answer });

    expect(outcome).toMatchObject({
      outcome: "done",
      text: "끝냈습니다",
      error: null,
      conversationId: "thr-1",
    });
    const [launch] = world.launches;
    expect(launch).toMatchObject({ exe: world.exe, cwd: world.cwd });
    expect(launch?.args).toContain("app-server");
    expect(launch?.env.CODEX_HOME).toBe(world.workerHome);
    expect(launch?.env).not.toHaveProperty("CLAUDECODE");
    expect(launch?.env).not.toHaveProperty("OPENAI_API_KEY");

    const methods = (await world.log()).flatMap((entry) => entry.in?.method ?? []);
    expect(methods).toEqual(["initialize", "initialized", "thread/start", "turn/start"]);
    const [initialize] = await world.received("initialize");
    expect(initialize?.params).toMatchObject({ capabilities: { experimentalApi: false } });
    const [start] = await world.received("turn/start");
    expect(start?.params).toEqual({
      threadId: "thr-1",
      input: [{ type: "text", text: "첫 지시", text_elements: [] }],
      model: "gpt-6.2-sol",
      effort: "low",
    });
    expect(seen.conversations).toEqual(["thr-1"]);
    expect(seen.steerable.at(-1)).toBeNull();
    await expectGone(await world.pids());
  });

  it("이어 할 때도 새 대화와 같은 설정을 모두 다시 준다", async () => {
    const world = await codexWorld();
    const extra = join(world.root, "extra");
    const reference = join(world.root, "reference");
    await mkdir(extra);
    await mkdir(reference);
    const grants = {
      folders: [
        { path: extra, access: "write" as const },
        { path: reference, access: "read" as const },
      ],
      domains: [],
    };
    await run({ steps: answer }, { grants }, world);
    const second = await run(
      { steps: answer },
      { grants, conversationId: "thr-old", prompt: "이어서" },
      world,
    );
    expect(second.outcome).toMatchObject({ outcome: "done", conversationId: "thr-old" });

    const [start] = await world.received("thread/start");
    const resumes = await world.received("thread/resume");
    expect(await world.received("thread/start")).toHaveLength(1);
    expect(resumes).toHaveLength(1);
    expect(start?.params).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
      developerInstructions: "역할 지시문",
      config: {
        web_search: "disabled",
        features: { plugins: false, apps: false },
        sandbox_workspace_write: { network_access: false, writable_roots: [extra] },
      },
    });
    expect(start?.params?.config).not.toHaveProperty("model_reasoning_effort");
    expect(resumes[0]?.params).toEqual({ ...start?.params, threadId: "thr-old" });
  });

  it("모델을 생략하면 model/list의 기본 모델을 지정한다", async () => {
    const world = await codexWorld();
    world.job.model = null;
    world.job.thinking = null;
    const { outcome } = await run({ steps: answer }, {}, world);
    expect(outcome.outcome).toBe("done");
    const [start] = await world.received("thread/start");
    const [turn] = await world.received("turn/start");
    expect(start?.params).toMatchObject({ model: "gpt-6.3-astra" });
    expect(turn?.params).toMatchObject({ model: "gpt-6.3-astra" });
    expect(turn?.params).not.toHaveProperty("effort");
  });

  it("기본 모델이 없으면 대화를 열지 않고 실패한다", async () => {
    const world = await codexWorld();
    world.job.model = null;
    const { outcome } = await run({ models: [{ model: "a", isDefault: false }] }, {}, world);
    expect(outcome.outcome).toBe("failed");
    expect(await world.received("thread/start")).toEqual([]);
  });

  it.each([
    ["승인 정책", { approvalPolicy: "never" }],
    ["승인자", { approvalsReviewer: "auto_review" }],
    ["샌드박스", { sandbox: { type: "dangerFullAccess" } }],
    ["네트워크", { sandbox: { networkAccess: true } }],
    ["쓰기 폴더", { sandbox: { writableRoots: ["C:\\"] } }],
    ["모델", { model: "other" }],
  ])("응답의 %s가 다르면 turn/start를 보내지 않는다", async (_, response) => {
    for (const conversationId of [null, "thr-old"]) {
      const { world, outcome, seen } = await run({ response, steps: answer }, { conversationId });
      expect(outcome.outcome).toBe("failed");
      expect(await world.received("turn/start")).toEqual([]);
      expect(seen.steerable.filter(Boolean)).toEqual([]);
      if (conversationId === null) expect(seen.conversations).toEqual([]);
      await expectGone(await world.pids());
    }
  });

  it("없는 대화는 새로 맡기라고 안내한다", async () => {
    const { outcome } = await run(
      {
        errors: {
          "thread/resume": { code: -32600, message: "no rollout found for thread id thr-old" },
        },
      },
      { conversationId: "thr-old" },
    );
    expect(outcome).toMatchObject({ outcome: "failed", error: expect.stringMatching(/새로/) });
  });

  it("turn/start가 실패하면 대화 ID를 알리지 않는다", async () => {
    const { world, outcome, seen } = await run({
      errors: { "turn/start": { code: -32600, message: "turn refused" } },
    });
    expect(outcome.outcome).toBe("failed");
    expect(seen.conversations).toEqual([]);
    expect(seen.steerable.filter(Boolean)).toEqual([]);
    await expectGone(await world.pids());
  });
});

describe("Codex 승인", { timeout: 20_000 }, () => {
  it.each<[ApprovalDecision, string]>([
    [{ decision: "allow" }, "accept"],
    [{ decision: "deny", reason: null }, "decline"],
    [{ decision: "aborted" }, "cancel"],
  ])("%o 결정은 %s로 답한다", async (decision, reply) => {
    const requests: unknown[] = [];
    const { world } = await run(
      { steps: [commandRequest(0), { answered: 1 }, ...answer] },
      {
        requestApproval: async (request) => {
          requests.push(request);
          return decision;
        },
      },
    );
    expect(requests).toEqual([
      {
        kind: "command",
        command: "npm install",
        cwd: "D:\\proj",
        files: [],
        host: null,
        reason: "패키지 설치",
      },
    ]);
    expect(await world.replies()).toEqual([{ id: 0, result: { decision: reply } }]);
    expect(await world.received("turn/steer")).toEqual([]);
  });

  it("거절 이유는 decline 뒤에 지시로 전한다", async () => {
    const { world, outcome } = await run(
      { steps: [commandRequest(0), { answered: 1 }, { steered: 1 }, ...answer] },
      { requestApproval: async () => ({ decision: "deny", reason: "버전을 고정하세요" }) },
    );
    expect(outcome.outcome).toBe("done");
    const log = (await world.log()).flatMap((entry) => (entry.in ? [entry.in] : []));
    const declined = log.findIndex((entry) => entry.method === undefined);
    const steered = log.findIndex((entry) => entry.method === "turn/steer");
    expect(log[declined]?.result).toEqual({ decision: "decline" });
    expect(steered).toBeGreaterThan(declined);
    expect(log[steered]?.params).toEqual({
      threadId: "thr-1",
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "[승인 거절] 이유: 버전을 고정하세요", text_elements: [] }],
    });
  });

  it("거절 이유를 전하지 못해도 턴은 끝까지 간다", async () => {
    const { outcome } = await run(
      { steer: "error", steps: [commandRequest(0), { steered: 1 }, ...answer] },
      { requestApproval: async () => ({ decision: "deny", reason: "안 됩니다" }) },
    );
    expect(outcome).toMatchObject({ outcome: "done", text: "끝냈습니다" });
  });

  it("함께 기다리는 요청은 각자의 결정을 각자의 번호로 답한다", async () => {
    let allowSecond!: () => void;
    const secondAnswered = new Promise<void>((resolve) => {
      allowSecond = resolve;
    });
    const { world } = await run(
      {
        steps: [
          commandRequest(0, "rm -rf /"),
          commandRequest(1, "npm test"),
          { answered: 2 },
          ...answer,
        ],
      },
      {
        requestApproval: async (request) => {
          if (request.command === "npm test") {
            allowSecond();
            return { decision: "allow" };
          }
          // 나중 요청의 답이 먼저 나가게 한다.
          await secondAnswered;
          return { decision: "deny", reason: null };
        },
      },
    );
    const replies = await world.replies();
    expect(replies).toHaveLength(2);
    expect(replies).toContainEqual({ id: 0, result: { decision: "decline" } });
    expect(replies).toContainEqual({ id: 1, result: { decision: "accept" } });
  });

  it("우리 요청과 번호가 같은 서버 요청을 답으로 착각하지 않는다", async () => {
    const { params } = commandRequest(0);
    const { world, outcome, seen } = await run({
      collide: { method: "item/commandExecution/requestApproval", params },
      steps: [{ answered: 1 }, ...answer],
    });
    const [turn] = await world.received("turn/start");
    expect(outcome.outcome).toBe("done");
    expect(seen.approvals).toHaveLength(1);
    expect(await world.replies()).toEqual([{ id: turn?.id, result: { decision: "decline" } }]);
    expect(seen.conversations).toEqual(["thr-1"]);
  });

  it("파일 요청에는 같은 itemId로 먼저 온 경로를 채운다", async () => {
    const changes = [
      { path: "D:\\out\\new.txt", kind: { type: "add" }, diff: "ok\n" },
      { path: "D:\\out\\old.txt", kind: { type: "delete" }, diff: "" },
    ];
    const { seen } = await run({
      steps: [
        {
          notify: "item/started",
          params: {
            turnId: "turn-1",
            item: { type: "fileChange", id: "exec-f", changes, status: "inProgress" },
          },
        },
        {
          request: "item/fileChange/requestApproval",
          id: 0,
          params: { ...thread, itemId: "exec-f", reason: null, grantRoot: null },
        },
        { answered: 1 },
        ...answer,
      ],
    });
    expect(seen.approvals).toEqual([
      {
        kind: "file_change",
        command: null,
        cwd: null,
        files: [
          { path: "D:\\out\\new.txt", change: "add" },
          { path: "D:\\out\\old.txt", change: "delete" },
        ],
        host: null,
        reason: null,
      },
    ]);
  });

  const fileItem = (changes: object[], itemId = "exec-f") => ({
    notify: "item/started",
    params: {
      turnId: "turn-1",
      item: { type: "fileChange", id: itemId, changes, status: "inProgress" },
    },
  });
  const fileRequest = (extra: object = {}, itemId = "exec-f") => ({
    request: "item/fileChange/requestApproval",
    id: 0,
    params: { ...thread, itemId, reason: null, grantRoot: null, ...extra },
  });
  const added = { path: "D:\\out\\new.txt", kind: { type: "add" }, diff: "ok\n" };

  it.each([
    ["명령도 호스트도 없는 요청", [commandRequest(0, null)]],
    ["호스트가 null인 빈 요청", [commandRequest(0, null, { networkApprovalContext: null })]],
    ["파일을 모르는 요청", [fileRequest({}, "exec-unknown")]],
    ["grantRoot가 있는 요청", [fileItem([added]), fileRequest({ grantRoot: "C:\\" })]],
  ])("%s은 올리지 않고 거절한 뒤 refusals에 남긴다", async (_, steps) => {
    const requestApproval = vi.fn(async (): Promise<ApprovalDecision> => ({ decision: "allow" }));
    const { world, outcome } = await run(
      { steps: [...steps, { answered: 1 }, ...answer] },
      { requestApproval },
    );
    expect(requestApproval).not.toHaveBeenCalled();
    expect(await world.replies()).toEqual([{ id: 0, result: { decision: "decline" } }]);
    expect(outcome.outcome).toBe("done");
    expect(outcome.refusals).toEqual([
      expect.objectContaining({ kind: "other", reason: expect.stringMatching(/\S/) }),
    ]);
  });

  it("명령이 없어도 호스트가 있으면 올린다", async () => {
    const { seen } = await run({
      steps: [
        commandRequest(0, null, { networkApprovalContext: { host: "example.org" } }),
        { answered: 1 },
        ...answer,
      ],
    });
    expect(seen.approvals).toEqual([
      expect.objectContaining({ kind: "command", command: null, host: "example.org" }),
    ]);
  });

  it.each([
    ["networkApprovalContext가 null", { networkApprovalContext: null }],
    ["host가 null", { networkApprovalContext: { host: null } }],
    ["host가 없음", { networkApprovalContext: {} }],
  ])("%s이어도 명령 요청을 올린다", async (_, extra) => {
    const { seen } = await run({
      steps: [commandRequest(0, "npm test", extra), { answered: 1 }, ...answer],
    });
    expect(seen.approvals).toEqual([expect.objectContaining({ command: "npm test", host: null })]);
  });

  const moved = {
    path: "D:\\proj\\a.txt",
    kind: { type: "update", move_path: "D:\\elsewhere\\a.txt" },
    diff: "",
  };

  it("파일 이동은 목적지도 승인 요청에 보여 준다", async () => {
    const { seen } = await run({
      steps: [fileItem([moved]), fileRequest(), { answered: 1 }, ...answer],
    });
    expect(seen.approvals).toHaveLength(1);
    expect(seen.approvals[0]?.files).toEqual([
      { path: moved.path, change: "delete" },
      { path: moved.kind.move_path, change: "add" },
    ]);
  });

  it("옮긴 파일은 목적지도 edited에 남는다", async () => {
    const { outcome } = await run({
      steps: [
        {
          notify: "item/completed",
          params: {
            turnId: "turn-1",
            item: { type: "fileChange", id: "m", changes: [moved], status: "completed" },
          },
        },
        ...answer,
      ],
    });
    expect([...(outcome.edited ?? [])].sort()).toEqual([moved.path, moved.kind.move_path].sort());
  });

  it("모르는 변경 종류는 update로 보여 준다", async () => {
    const { seen } = await run({
      steps: [
        fileItem([{ path: added.path, kind: { type: "chmod" }, diff: "" }]),
        fileRequest(),
        { answered: 1 },
        ...answer,
      ],
    });
    expect(seen.approvals[0]?.files).toEqual([{ path: added.path, change: "update" }]);
  });

  it.each([
    "item/permissions/requestApproval",
    "item/tool/requestUserInput",
    "mcpServer/elicitation/request",
    "execCommandApproval",
    "applyPatchApproval",
  ])("%s는 허락하지 않고 오류로 답한다", async (method) => {
    const requestApproval = vi.fn(async (): Promise<ApprovalDecision> => ({ decision: "allow" }));
    const { world } = await run(
      {
        steps: [
          { request: method, id: 0, params: { ...thread, itemId: "x", command: "whoami" } },
          { answered: 1 },
          ...answer,
        ],
      },
      { requestApproval },
    );
    expect(requestApproval).not.toHaveBeenCalled();
    expect(await world.replies()).toEqual([
      { id: 0, error: expect.objectContaining({ code: -32601 }) },
    ]);
  });
});

describe("Codex 도는 중 지시", { timeout: 30_000 }, () => {
  async function steering(scenario: object) {
    const world = await codexWorld();
    await world.scenario(scenario);
    const harness = turnHarness(world.job);
    const outcome = world.driver.runTurn(harness.input);
    const steer = await Promise.race([
      harness.steerable,
      outcome.then((result) => {
        throw new Error(`지시를 받기 전에 끝남: ${result.error}`);
      }),
    ]);
    return { world, steer, outcome };
  }

  it("지금 턴을 지정해 넘기고 true를 돌려준다", async () => {
    const { world, steer, outcome } = await steering({ steps: [{ steered: 1 }, ...answer] });
    expect(await steer({ id: "a.json", text: "추가 지시" })).toBe(true);
    const result = await outcome;
    expect(result.outcome).toBe("done");
    expect(result.unconfirmed ?? []).toEqual([]);
    const [sent] = await world.received("turn/steer");
    expect(sent?.params).toEqual({
      threadId: "thr-1",
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "추가 지시", text_elements: [] }],
    });
  });

  it("턴이 끝난 뒤에 넘기면 false다. 다음 턴에 다시 보내야 한다", async () => {
    const { world, steer, outcome } = await steering({ steps: answer });
    await outcome;
    expect(await steer({ id: "late.json", text: "늦은 지시" })).toBe(false);
    expect(await world.received("turn/steer")).toEqual([]);
  });

  it("RPC 오류면 false다", async () => {
    const { steer, outcome } = await steering({
      steer: "error",
      steps: [{ steered: 1 }, ...answer],
    });
    expect(await steer({ id: "a.json", text: "추가" })).toBe(false);
    expect((await outcome).unconfirmed ?? []).toEqual([]);
  });

  it("답이 오기 전에 연결이 끊기면 true이고 unconfirmed에 담는다", async () => {
    const { steer, outcome } = await steering({ steer: "exit" });
    expect(await steer({ id: "a.json", text: "추가" })).toBe(true);
    expect(await outcome).toMatchObject({ outcome: "failed", unconfirmed: ["a.json"] });
  });

  it("답이 오기 전에 턴이 끝나면 unconfirmed에 담는다", async () => {
    const { steer, outcome } = await steering({
      steer: "silent",
      steps: [{ steered: 1 }, ...answer],
    });
    const sent = steer({ id: "a.json", text: "추가" });
    expect(await outcome).toMatchObject({ outcome: "done", unconfirmed: ["a.json"] });
    expect(await sent).toBe(true);
  });

  it("5초 안에 답이 없으면 true이고, 늦게 성공 답이 오면 unconfirmed에서 뺀다", async () => {
    const { steer, outcome } = await steering({
      steer: "late",
      steps: [{ steered: 2 }, ...answer],
    });
    expect(await steer({ id: "a.json", text: "하나" })).toBe(true);
    expect(await steer({ id: "b.json", text: "둘" })).toBe(true);
    const result = await outcome;
    expect(result.outcome).toBe("done");
    expect(result.unconfirmed ?? []).toEqual([]);
  });
});

describe("Codex 결과", { timeout: 20_000 }, () => {
  const item = (value: object, threadId = "thr-1") => ({
    notify: "item/completed",
    params: { threadId, turnId: "turn-1", item: value },
  });

  it("commentary는 답변이 아니고 마지막 final_answer를 쓴다", async () => {
    const { outcome } = await run({
      steps: [
        message("먼저 읽겠습니다", "commentary"),
        message("첫 답"),
        message("마지막 답"),
        message("덧붙이는 말", "commentary"),
        done,
      ],
    });
    expect(outcome.text).toBe("마지막 답");
  });

  it("final_answer가 없으면 turn.items의 답을 쓴다", async () => {
    const { outcome } = await run({
      steps: [
        message("phase 없는 중간", null),
        {
          completed: {
            status: "completed",
            items: [{ type: "agentMessage", id: "m", text: "요약의 답", phase: "final_answer" }],
          },
        },
      ],
    });
    expect(outcome).toMatchObject({ outcome: "done", text: "요약의 답" });
  });

  it("commentary만 있으면 failed다", async () => {
    const { outcome } = await run({ steps: [message("생각 중", "commentary"), done] });
    expect(outcome.outcome).toBe("failed");
  });

  it("하위 스레드의 완료와 답변으로는 끝나거나 바뀌지 않는다", async () => {
    const child = { type: "agentMessage", id: "c", text: "하위의 답", phase: "final_answer" };
    const { outcome } = await run({
      steps: [
        item(child, "thr-child"),
        { completed: { threadId: "thr-child", status: "failed", error: { message: "하위" } } },
        message("본 답변"),
        item(child, "thr-child"),
        done,
      ],
    });
    expect(outcome).toMatchObject({ outcome: "done", text: "본 답변" });
  });

  it("app-server가 도중에 죽으면 답이 있었어도 failed다", async () => {
    const { outcome, seen } = await run({ steps: [message("반쯤 한 답"), { exit: 1 }] });
    expect(outcome).toMatchObject({ outcome: "failed", error: expect.stringMatching(/\S/) });
    expect(seen.steerable.at(-1)).toBeNull();
  });

  it.each([
    ["unauthorized", /로그인/],
    ["usageLimitExceeded", /한도/],
    ["rateLimitExceeded", /한도/],
    ["modelNotFound", /모델/],
    ["other", /원문 오류 내용/],
  ])("%s 실패는 알맞은 안내를 담는다", async (codexErrorInfo, expected) => {
    const { outcome } = await run({
      steps: [
        {
          completed: {
            status: "failed",
            error: { message: "원문 오류 내용", codexErrorInfo },
          },
        },
      ],
    });
    expect(outcome).toMatchObject({ outcome: "failed", error: expect.stringMatching(expected) });
  });

  it("부탁하지 않은 interrupted는 failed이고 steer를 안내한다", async () => {
    const { outcome } = await run({
      steps: [message("답"), { completed: { status: "interrupted" } }],
    });
    expect(outcome).toMatchObject({ outcome: "failed", error: expect.stringContaining("steer") });
  });

  it("진행 상황과 고친 파일을 모은다", async () => {
    const world = await codexWorld();
    const ok = join(world.cwd, "ok.txt");
    const rejected = join(world.cwd, "rejected.txt");
    const change = (path: string, status: string, threadId = "thr-1") =>
      item(
        { type: "fileChange", id: path, changes: [{ path, kind: { type: "add" } }], status },
        threadId,
      );
    const { outcome, seen } = await run(
      {
        steps: [
          {
            notify: "item/started",
            params: {
              turnId: "turn-1",
              item: { type: "commandExecution", id: "c", command: "dir", status: "inProgress" },
            },
          },
          change(ok, "completed"),
          change(rejected, "declined"),
          ...answer,
        ],
      },
      {},
      world,
    );
    expect(outcome.edited).toEqual([ok]);
    expect(seen.progress.at(-1)).toMatchObject({ lastTool: "commandExecution", toolCalls: 1 });
  });
});

describe("Codex 중단과 프로세스", { timeout: 30_000 }, () => {
  async function aborting(scenario: object, overrides: Partial<TurnInput> = {}) {
    const world = await codexWorld();
    await world.scenario(scenario);
    const harness = turnHarness(world.job, overrides);
    const outcome = world.driver.runTurn(harness.input);
    const running = () =>
      vi.waitFor(async () => expect(await world.pids()).toHaveLength(2), { timeout: 10_000 });
    return { world, outcome, running, ...harness };
  }
  const background = { stubborn: true, steps: [{ spawn: true }] };

  it("interrupt로 끝나도 app-server와 그 자식을 모두 끈다", async () => {
    const { world, outcome, running, controller, seen } = await aborting(background);
    await running();
    controller.abort();
    expect((await outcome).outcome).toBe("cancelled");
    const [interrupt] = await world.received("turn/interrupt");
    expect(interrupt?.params).toEqual({ threadId: "thr-1", turnId: "turn-1" });
    const events = (await world.log()).map((entry) => entry.in?.method ?? entry.event);
    const ended = events.indexOf("stdin-end");
    if (ended !== -1) expect(ended).toBeGreaterThan(events.indexOf("turn/interrupt"));
    expect(seen.steerable.at(-1)).toBeNull();
    await expectGone(await world.pids());
  });

  it("interrupt에 답이 없어도 끄고 cancelled로 돌려준다", async () => {
    const { world, outcome, running, controller } = await aborting({
      ...background,
      interrupt: "ignore",
    });
    await running();
    controller.abort();
    expect((await outcome).outcome).toBe("cancelled");
    await expectGone(await world.pids());
  });

  it("승인을 기다리다 중단하면 cancel로 답하고 interrupt한다", async () => {
    let asked!: () => void;
    const waiting = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const controller = new AbortController();
    const { world, outcome } = await aborting(
      { stubborn: true, steps: [{ spawn: true }, commandRequest(0)] },
      {
        signal: controller.signal,
        requestApproval: () =>
          new Promise<ApprovalDecision>((resolve) => {
            // 실행기는 desk를 닫은 다음에 abort한다.
            controller.signal.addEventListener("abort", () => resolve({ decision: "aborted" }));
            asked();
          }),
      },
    );
    await waiting;
    controller.abort();
    expect((await outcome).outcome).toBe("cancelled");
    expect(await world.replies()).toEqual([{ id: 0, result: { decision: "cancel" } }]);
    expect(await world.received("turn/interrupt")).toHaveLength(1);
    await expectGone(await world.pids());
  });

  it("턴을 시작하기 전에 중단해도 cancelled이고 남는 프로세스가 없다", async () => {
    const { world, outcome, controller } = await aborting({
      stubborn: true,
      silent: ["thread/start"],
    });
    await vi.waitFor(async () => expect(await world.received("thread/start")).toHaveLength(1), {
      timeout: 10_000,
    });
    controller.abort();
    expect((await outcome).outcome).toBe("cancelled");
    expect(await world.received("turn/start")).toEqual([]);
    await expectGone(await world.pids());
  });

  it.each([
    ["app-server가 남는 경우", true],
    ["stdin을 닫으면 끝나는 경우", false],
  ])("정상으로 끝난 턴도 자식까지 끈다: %s", async (_, stubborn) => {
    const { world, outcome } = await run({ stubborn, steps: [{ spawn: true }, ...answer] });
    expect(outcome).toMatchObject({ outcome: "done", text: "끝냈습니다" });
    const pids = await world.pids();
    expect(pids).toHaveLength(2);
    await expectGone(pids);
    // stdin을 먼저 닫으면 app-server가 바로 끝나 자식을 찾을 수 없다.
    expect((await world.log()).map((entry) => entry.event)).not.toContain("stdin-end");
  });

  it("자식이 stdout을 잡은 채 app-server가 죽으면 failed로 끝난다", async () => {
    const { outcome } = await run({
      steps: [{ spawn: "hold" }, message("반쯤 한 답"), { exit: 1 }],
    });
    expect(outcome.outcome).toBe("failed");
  });

  it("완료를 알리고 죽었으면 자식이 stdout을 잡고 있어도 done이다", async () => {
    const { outcome } = await run({ steps: [{ spawn: "hold" }, ...answer, { exit: 0 }] });
    expect(outcome).toMatchObject({ outcome: "done", text: "끝냈습니다" });
  });

  it("stderr를 많이 써도 멈추지 않는다", async () => {
    const { outcome } = await run({ steps: [{ stderr: 2_000_000 }, ...answer] });
    expect(outcome.outcome).toBe("done");
  });

  it("죽은 이유에는 stderr의 끝부분만 남긴다", async () => {
    const { outcome } = await run({
      steps: [{ stderr: 1_000_000, tail: "STDERR-TAIL-MARKER" }, { exit: 1 }],
    });
    expect(outcome.outcome).toBe("failed");
    expect(outcome.error).toContain("STDERR-TAIL-MARKER");
    expect(outcome.error?.length).toBeLessThan(6000);
  });

  it("다른 일의 열린 폴더는 섞이지 않는다", async () => {
    const world = await codexWorld();
    const extra = join(world.root, "extra");
    await mkdir(extra);
    await run(
      { steps: answer },
      { grants: { folders: [{ path: extra, access: "write" }], domains: [] } },
      world,
    );
    await run({ steps: answer }, { grants: noGrants, conversationId: "thr-1" }, world);
    const [resume] = await world.received("thread/resume");
    expect(resume?.params).toMatchObject({
      config: { sandbox_workspace_write: { writable_roots: [] } },
    });
  });
});
