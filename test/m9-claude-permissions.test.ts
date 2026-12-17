// M9 명세 7절의 권한 판정.
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join, parse, sep } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sensitiveReason } from "../src/approval/sensitive-folders.js";
import {
  judgeTool,
  type PermissionScope,
  permissionHandlers,
} from "../src/engine/local/claude/permissions.js";
import type { Refusal } from "../src/engine/types.js";
import { claudeDirs } from "./m9-claude-fixtures.js";

const windows = process.platform === "win32";

// 파일 시스템 호출을 지켜본다. 네트워크 경로는 적어 두고 로컬의 없는 곳으로 바꿔, 실제로 접속하지 않는다.
const spy = vi.hoisted(() => {
  const network: string[] = [];
  /** 경로에 이 이름이 들어 있으면 realpath가 네트워크 경로를 돌려준다 */
  const links = new Map<string, string>();
  /** 있는 것으로 답할 네트워크 폴더. 작업 폴더가 공유 안에 있는 경우에 쓴다 */
  const present = new Set<string>();
  const wrap = (fn: (...args: unknown[]) => unknown, name: string, promised: boolean): unknown =>
    new Proxy(fn, {
      apply(target, self, args) {
        const [path] = args;
        if (typeof path === "string") {
          const link = [...links].find(([part]) => path.includes(part));
          if (link && name.startsWith("realpath")) {
            if (promised) return Promise.resolve(link[1]);
            const callback = args.at(-1);
            if (typeof callback === "function") return callback(null, link[1]);
            return link[1];
          }
          if (present.has(path) && name.startsWith("realpath")) {
            if (promised) return Promise.resolve(path);
            const callback = args.at(-1);
            if (typeof callback === "function") return callback(null, path);
            return path;
          }
          if (/^[\\/]{2}/.test(path)) {
            network.push(path);
            args[0] = "m9-blocked-network-path/none";
          }
        }
        return Reflect.apply(target, self, args);
      },
      get(target, key) {
        const value = Reflect.get(target, key);
        return key === "native" ? wrap(value as typeof fn, name, promised) : value;
      },
    });
  const watch = (module: object, promised: boolean): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(module).map(([name, value]) => [
        name,
        typeof value === "function" && /^[a-z]/.test(name)
          ? wrap(value as (...args: unknown[]) => unknown, name, promised)
          : value,
      ]),
    );
  return { network, links, present, watch };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = spy.watch(await importOriginal<object>(), true);
  return { ...fs, default: fs };
});

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  const fs = spy.watch(original, false);
  fs.promises = spy.watch(original.promises, true);
  return { ...fs, default: fs };
});
const OWN = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";

let dirs: Awaited<ReturnType<typeof claudeDirs>>;
let closed: PermissionScope;
let open: PermissionScope;

beforeEach(async () => {
  spy.network.length = 0;
  spy.links.clear();
  spy.present.clear();
  dirs = await claudeDirs();
  closed = {
    cwd: dirs.cwd,
    configDir: dirs.configDir,
    conversationId: OWN,
    userHome: dirs.userHome,
    grants: { folders: [], domains: [] },
  };
  open = { ...closed, grants: { folders: [], domains: ["example.org"] } };
});

const judge = (scope: PermissionScope, tool: string, input: Record<string, unknown> = {}) =>
  judgeTool({ tool, input }, scope);

async function allowed(scope: PermissionScope, tool: string, input: Record<string, unknown> = {}) {
  const verdict = await judge(scope, tool, input);
  expect(verdict, `${tool} ${JSON.stringify(input)}`).toEqual({ allow: true });
}

async function denied(
  scope: PermissionScope,
  tool: string,
  input: Record<string, unknown> = {},
  refusal?: Refusal,
) {
  const verdict = await judge(scope, tool, input);
  expect(verdict, `${tool} ${JSON.stringify(input)}`).toMatchObject({
    allow: false,
    reason: expect.stringMatching(/\S/),
    ...(refusal ? { refusal } : {}),
  });
}

describe("도구별 허용", () => {
  it.each(["Bash", "PowerShell"])("%s는 닫힌 일에만 있고 거절은 command로 남긴다", async (tool) => {
    await allowed(closed, tool, { command: "npm test" });
    await denied(open, tool, { command: "npm test" }, { kind: "command", target: "npm test" });
  });

  it.each(["TaskStop", "Skill"])("%s는 연 일에서 거절한다", async (tool) => {
    await allowed(closed, tool);
    await denied(open, tool, {}, { kind: "other", target: tool });
  });

  it.each(["Agent", "Task"])("%s는 둘 다 허용한다", async (tool) => {
    await allowed(closed, tool);
    await allowed(open, tool);
  });

  it.each([
    "WebSearch",
    "Monitor",
    "Workflow",
    "CronCreate",
    "RemoteTrigger",
    "SendMessage",
    "ToolSearch",
    "mcp__server__run",
    "bash",
  ])("%s는 둘 다 거절한다", async (tool) => {
    await denied(closed, tool, {}, { kind: "other", target: tool });
    await denied(open, tool);
  });

  it("거절 문구에 계속하고 마지막 답변에 못 한 일을 적으라고 담는다", async () => {
    const verdict = await judge(open, "Bash", { command: "ls" });
    expect(verdict).toMatchObject({ allow: false, reason: expect.stringMatching(/계속/) });
    expect(verdict).toMatchObject({ allow: false, reason: expect.stringMatching(/답변/) });
  });
});

describe("WebFetch", () => {
  const fetch = (url: unknown) => ({ url, prompt: "title" });

  it("닫힌 일에서는 내장 허용 사이트도 거절한다", async () => {
    await denied(closed, "WebFetch", fetch("https://docs.python.org/3/"), {
      kind: "network",
      target: "docs.python.org",
    });
    await denied(closed, "WebFetch", fetch("https://example.org/"));
  });

  it.each(["https://example.org/a?b=1", "http://example.org", "https://EXAMPLE.ORG/"])(
    "연 도메인 %s는 허용한다",
    async (url) => {
      await allowed(open, "WebFetch", fetch(url));
    },
  );

  it.each([
    ["https://api.example.org/", "api.example.org"],
    ["https://example.org.evil.com/", "example.org.evil.com"],
    ["https://notexample.org/", "notexample.org"],
    ["https://docs.python.org/3/", "docs.python.org"],
    ["https://evil.com/?u=https://example.org", "evil.com"],
    ["https://example.org@evil.com/", "evil.com"],
  ])("%s는 다른 호스트라 거절한다", async (url, host) => {
    await denied(open, "WebFetch", fetch(url), { kind: "network", target: host });
  });

  it.each(["https://example.org:8443/a", "https://example.org./", "http://EXAMPLE.org.:8080/"])(
    "%s는 포트와 끝의 점을 빼면 연 도메인이라 허용한다",
    async (url) => {
      await allowed(open, "WebFetch", fetch(url));
    },
  );

  it.each([
    "https://evil.com.:443/",
    "https://api.example.org./",
    "https://example.org.evil.com./",
    "https://evil.com:443/example.org",
  ])("%s는 포트와 점을 떼도 다른 호스트다", async (url) => {
    await denied(open, "WebFetch", fetch(url));
  });

  it("상위 도메인은 하위 도메인을 열었다고 열리지 않는다", async () => {
    const sub = { ...open, grants: { folders: [], domains: ["docs.example.org"] } };
    await allowed(sub, "WebFetch", fetch("https://docs.example.org/"));
    await denied(sub, "WebFetch", fetch("https://example.org/"));
  });

  it.each([
    "ftp://example.org/a",
    "file://example.org/etc/passwd",
    "example.org",
    "not a url",
    undefined,
    42,
  ])("%s는 거절한다", async (url) => {
    await denied(open, "WebFetch", fetch(url));
  });
});

describe("닫힌 일의 읽기", () => {
  it("작업 폴더 밖도 읽는다", async () => {
    await allowed(closed, "Read", { file_path: join(dirs.outside, "a.txt") });
    await allowed(closed, "Glob", { pattern: "*", path: dirs.outside });
    await allowed(closed, "Grep", { pattern: "x", path: dirs.outside });
    await allowed(closed, "Grep", { pattern: "x" });
  });

  it("로그인 정보가 있는 곳은 거절하고 실제 경로를 남긴다", async () => {
    const key = join(dirs.userHome, ".ssh", "id_rsa");
    await denied(closed, "Read", { file_path: key }, { kind: "read", target: key });
    await denied(closed, "Read", { file_path: join(dirs.configDir, ".credentials.json") });
    await denied(closed, "Read", { file_path: join(dirs.userHome, ".claude", "x.json") });
    await denied(closed, "Glob", { pattern: "*", path: join(dirs.userHome, ".ssh") });
  });

  it("그런 폴더를 품은 곳의 검색도 거절한다", async () => {
    await denied(closed, "Grep", { pattern: "KEY", path: dirs.userHome });
    await denied(closed, "Glob", { pattern: "**/*", path: parse(dirs.userHome).root });
  });

  it("절대 경로 pattern으로 돌아가지 못한다", async () => {
    await denied(closed, "Glob", {
      pattern: `${join(dirs.userHome, ".ssh").replaceAll("\\", "/")}/*`,
    });
  });

  it("~로 적어도 거절한다", async () => {
    await denied(closed, "Read", { file_path: "~/.ssh/id_rsa" });
    await denied(closed, "Grep", { pattern: "x", path: "~" });
  });

  it("~는 민감한 폴더를 찾는 홈이 아니라 PC의 홈이다", async () => {
    const docs = join(dirs.userHome, "docs");
    await mkdir(docs);
    const scope: PermissionScope = {
      ...open,
      userHome: join(dirs.root, "another"),
      grants: { folders: [{ path: docs, access: "read" }], domains: ["example.org"] },
    };
    await allowed(scope, "Read", { file_path: "~/docs/a.txt" });
  });

  it("열어 준 폴더는 걸리는 곳이어도 읽는다", async () => {
    const ssh = join(dirs.userHome, ".ssh");
    for (const access of ["read", "write"] as const) {
      const scope = { ...closed, grants: { folders: [{ path: ssh, access }], domains: [] } };
      await allowed(scope, "Read", { file_path: join(ssh, "id_rsa") });
    }
  });

  it.runIf(windows)("대소문자나 /c/ 형식을 바꿔도 거절한다", async () => {
    const key = join(dirs.userHome, ".ssh", "id_rsa");
    await denied(closed, "Read", { file_path: key.toUpperCase() });
    await denied(closed, "Read", {
      file_path: `/${key[0]?.toLowerCase()}${key.slice(2).replaceAll("\\", "/")}`,
    });
  });
});

describe("연 일의 읽기", () => {
  it("작업 폴더와 연 폴더만 읽는다", async () => {
    const reference = join(dirs.root, "reference");
    const writable = join(dirs.root, "writable");
    await mkdir(reference);
    await mkdir(writable);
    const scope: PermissionScope = {
      ...open,
      grants: {
        folders: [
          { path: reference, access: "read" },
          { path: writable, access: "write" },
        ],
        domains: ["example.org"],
      },
    };
    await allowed(scope, "Read", { file_path: join(dirs.cwd, "a.txt") });
    await allowed(scope, "Read", { file_path: "sub/a.txt" });
    await allowed(scope, "Glob", { pattern: "**/*.ts" });
    await allowed(scope, "Glob", { pattern: `${dirs.cwd.replaceAll("\\", "/")}/**/*.ts` });
    await allowed(scope, "Grep", { pattern: "x" });
    await allowed(scope, "Read", { file_path: join(reference, "a.txt") });
    await allowed(scope, "Grep", { pattern: "x", path: writable });
    const outside = join(dirs.outside, "a.txt");
    await denied(scope, "Read", { file_path: outside }, { kind: "read", target: outside });
    await denied(scope, "Glob", { pattern: "*", path: dirs.outside });
    await denied(scope, "Grep", { pattern: "x", path: dirs.root });
  });

  it.each(["../outside/*", "**/../../outside/*", "sub/../../*"])(
    "Glob pattern %s는 거절한다",
    async (pattern) => {
      await denied(open, "Glob", { pattern });
    },
  );

  it.each([
    "{src,../outside}/*",
    "{../outside,src}/**",
    "src/{a,../../outside}/*",
    "{a,{b,../../outside}}/*",
  ])("중괄호의 갈래가 밖이면 %s는 거절한다", async (pattern) => {
    await denied(open, "Glob", { pattern });
  });

  it("중괄호 갈래에 섞인 절대 경로도 판정한다", async () => {
    const outside = dirs.outside.replaceAll("\\", "/");
    await denied(open, "Glob", { pattern: `{src,${outside}}/*` });
    const user = dirs.userHome.replaceAll("\\", "/");
    await denied(closed, "Glob", { pattern: `${user}/{docs,.ssh}/*` });
  });

  it.each(["src/{a,b}/*.ts", "**/*.{ts,tsx}", "app/(main)/*.tsx", "(group)/**/page.ts"])(
    "안쪽만 가리키는 %s는 허용한다",
    async (pattern) => {
      await allowed(open, "Glob", { pattern });
    },
  );

  it("Glob의 절대 경로 pattern도 판정한다", async () => {
    await denied(open, "Glob", { pattern: `${dirs.outside.replaceAll("\\", "/")}/**/*` });
  });

  it.each([
    ["Read", {}],
    ["Read", { file_path: 1 }],
    ["Write", {}],
    ["Edit", { file_path: null }],
    ["NotebookEdit", { file_path: "a.ipynb" }],
    ["Glob", { pattern: "*", path: ["x"] }],
  ] as const)("%s의 경로가 문자열이 아니면 거절한다(%o)", async (tool, input) => {
    await denied(open, tool, input);
  });
});

describe("이 일의 기록 폴더", () => {
  const record = (id: string) => join(dirs.configDir, "projects", "D--project", id);

  it.each(["closed", "open"])("%s 일에서 자기 대화의 긴 결과를 읽는다", async (kind) => {
    const scope = kind === "open" ? open : closed;
    const file = join(record(OWN), "tool-results", "a.txt");
    await allowed(scope, "Read", { file_path: file });
  });

  it("다른 대화의 폴더와 이름만 흉내 낸 곳은 읽지 못한다", async () => {
    for (const file of [
      join(record(OTHER), "tool-results", "a.txt"),
      join(record(OTHER), OWN, "a.txt"),
      join(dirs.configDir, OWN, "a.txt"),
      join(dirs.configDir, ".credentials.json"),
    ]) {
      await denied(closed, "Read", { file_path: file });
      await denied(open, "Read", { file_path: file });
    }
    await denied(open, "Read", { file_path: join(dirs.outside, OWN, "a.txt") });
    await denied(open, "Read", {
      file_path: `${record(OWN)}${sep}..${sep}..${sep}..${sep}.credentials.json`,
    });
  });

  it("기록 폴더에 쓰지는 못한다", async () => {
    await denied(closed, "Write", { file_path: join(record(OWN), "a.txt") });
    await denied(open, "Write", { file_path: join(record(OWN), "a.txt") });
  });
});

describe("쓰기", () => {
  const tools = [
    ["Write", "file_path"],
    ["Edit", "file_path"],
    ["NotebookEdit", "notebook_path"],
  ] as const;

  it.each(tools)("%s는 작업 폴더와 쓰기로 연 폴더만", async (tool, key) => {
    const reference = join(dirs.root, "reference");
    const writable = join(dirs.root, "writable");
    await mkdir(reference);
    await mkdir(writable);
    for (const base of [closed, open]) {
      const scope: PermissionScope = {
        ...base,
        grants: {
          ...base.grants,
          folders: [
            { path: reference, access: "read" },
            { path: writable, access: "write" },
          ],
        },
      };
      await allowed(scope, tool, { [key]: join(dirs.cwd, "new", "deep", "a.ipynb") });
      await allowed(scope, tool, { [key]: "sub/a.ipynb" });
      await allowed(scope, tool, { [key]: join(writable, "a.ipynb") });
      const target = join(reference, "a.ipynb");
      await denied(scope, tool, { [key]: target }, { kind: "write", target });
      await denied(scope, tool, { [key]: join(dirs.outside, "a.ipynb") });
    }
  });

  it("..과 비슷한 이름의 옆 폴더로 나가지 못한다", async () => {
    const escaped = join(dirs.root, "outside.txt");
    await denied(
      closed,
      "Write",
      { file_path: "../outside.txt" },
      {
        kind: "write",
        target: escaped,
      },
    );
    await denied(closed, "Write", { file_path: `${dirs.cwd}${sep}..${sep}outside.txt` });
    await denied(closed, "Write", { file_path: `${dirs.cwd}-other${sep}a.txt` });
    await denied(closed, "Write", { file_path: "~/a.txt" });
  });

  it.runIf(windows)("Windows에서는 대소문자가 달라도 같은 폴더이고 /c/를 읽는다", async () => {
    const slash = (path: string) =>
      `/${path[0]?.toLowerCase()}${path.slice(2).replaceAll("\\", "/")}`;
    await allowed(closed, "Write", { file_path: join(dirs.cwd.toUpperCase(), "a.txt") });
    await allowed(closed, "Write", { file_path: slash(join(dirs.cwd, "a.txt")) });
    await denied(closed, "Write", { file_path: slash(join(dirs.outside, "a.txt")) });
  });

  it.skipIf(windows)("Windows가 아니면 대소문자가 다른 폴더는 밖이다", async () => {
    await denied(closed, "Write", { file_path: join(dirs.cwd.toUpperCase(), "a.txt") });
  });
});

describe("작업 폴더 안의 링크", () => {
  const link = (target: string, name: string) => symlink(target, join(dirs.cwd, name), "junction");

  it("밖을 가리키면 아직 없는 파일도 밖이다", async () => {
    await link(dirs.outside, "linked");
    const through = join(dirs.cwd, "linked", "new", "a.txt");
    const real = join(dirs.outside, "new", "a.txt");
    await denied(closed, "Write", { file_path: through }, { kind: "write", target: real });
    await denied(closed, "Edit", { file_path: "linked/a.txt" });
    await denied(open, "Read", { file_path: "linked/a.txt" });
    await denied(open, "Grep", { pattern: "x", path: "linked" });
    await denied(open, "Glob", { pattern: `${dirs.cwd.replaceAll("\\", "/")}/linked/*` });
  });

  it("로그인 정보 폴더를 가리키면 닫힌 일도 읽지 못한다", async () => {
    await link(join(dirs.userHome, ".ssh"), "keys");
    await denied(closed, "Read", { file_path: "keys/id_rsa" });
  });

  it("가리키는 곳이 사라진 링크를 안쪽으로 보지 않는다", async () => {
    const gone = join(dirs.outside, "gone");
    await mkdir(gone);
    await link(gone, "dangling");
    await rm(gone, { recursive: true });
    await denied(closed, "Write", { file_path: "dangling/a.txt" });
  });

  it("없는 파일을 가리키는 파일 링크로 밖에 쓰지 못한다", async (context) => {
    try {
      await symlink(join(dirs.outside, "later.txt"), join(dirs.cwd, "file-link"), "file");
    } catch {
      context.skip();
    }
    await denied(closed, "Write", { file_path: "file-link" });
  });

  it("안을 가리키는 링크는 안이다", async () => {
    await mkdir(join(dirs.cwd, "real"));
    await writeFile(join(dirs.cwd, "real", "a.txt"), "");
    await link(join(dirs.cwd, "real"), "alias");
    await allowed(open, "Edit", { file_path: "alias/a.txt" });
  });
});

describe("훅과 콜백", () => {
  function handlers(scope: PermissionScope) {
    const refusals: Refusal[] = [];
    const { hooks, canUseTool } = permissionHandlers(scope, (refusal) => refusals.push(refusal));
    const matchers = hooks.PreToolUse ?? [];
    async function hook(tool: string, input: unknown, cwd = scope.cwd, id = "toolu_1") {
      const outputs: object[] = [];
      for (const { hooks: list } of matchers) {
        for (const run of list) {
          outputs.push(
            await run(
              {
                hook_event_name: "PreToolUse",
                tool_name: tool,
                tool_input: input,
                tool_use_id: id,
                session_id: OWN,
                transcript_path: "",
                cwd,
              },
              id,
              { signal: new AbortController().signal },
            ),
          );
        }
      }
      expect(outputs).toHaveLength(1);
      return outputs[0];
    }
    const callback = (tool: string, input: Record<string, unknown>, id = "toolu_1") =>
      canUseTool(tool, input, {
        signal: new AbortController().signal,
        toolUseID: id,
        requestId: "r1",
      });
    return { matchers, hook, callback, refusals };
  }

  const decision = (value: string) => ({
    hookSpecificOutput: expect.objectContaining({
      hookEventName: "PreToolUse",
      permissionDecision: value,
    }),
  });

  it("훅은 모든 도구에 걸린다", () => {
    const { matchers } = handlers(open);
    expect(matchers.length).toBeGreaterThan(0);
    for (const { matcher } of matchers) expect([undefined, "", "*", ".*"]).toContain(matcher);
  });

  it("훅은 거절이면 deny, 허용한 WebFetch면 allow, 나머지는 비운다", async () => {
    const { hook, refusals } = handlers(open);
    expect(await hook("WebFetch", { url: "https://example.org/" })).toEqual(decision("allow"));
    expect(await hook("WebFetch", { url: "https://docs.python.org/3/" })).toEqual(decision("deny"));
    expect(await hook("Bash", { command: "ls" })).toEqual(decision("deny"));
    expect(await hook("Write", { file_path: "a.txt" })).toEqual({});
    expect(await hook("Read", { file_path: "a.txt" })).toEqual({});
    expect(await hook("Agent", {})).toEqual({});
    expect(refusals).toEqual([
      { kind: "network", target: "docs.python.org" },
      { kind: "command", target: "ls" },
    ]);
  });

  it("닫힌 일의 훅은 셸 호출을 스스로 허용하지 않고 비운다", async () => {
    const { hook } = handlers(closed);
    expect(await hook("Bash", { command: "ls" })).toEqual({});
  });

  it("콜백은 허용된 읽기만 허용한다", async () => {
    const { callback, refusals } = handlers(closed);
    expect(await callback("Read", { file_path: join(dirs.outside, "a.txt") })).toMatchObject({
      behavior: "allow",
    });
    expect(refusals).toEqual([]);
    // 여기까지 온 쓰기는 CLI가 따로 지키는 파일이다.
    for (const [tool, input] of [
      ["Write", { file_path: join(dirs.cwd, ".claude", "settings.json") }],
      ["Edit", { file_path: join(dirs.cwd, ".mcp.json") }],
      ["Write", { file_path: join(dirs.outside, "a.txt") }],
      ["Bash", { command: "ls" }],
      ["WebFetch", { url: "https://example.org/" }],
      ["Agent", {}],
      ["Read", { file_path: join(dirs.userHome, ".ssh", "id_rsa") }],
    ] as const) {
      const verdict = await callback(tool, input);
      expect(verdict, `${tool}`).toMatchObject({ behavior: "deny" });
      expect(verdict).not.toHaveProperty("interrupt", true);
    }
    expect(refusals).toContainEqual({
      kind: "write",
      target: join(dirs.cwd, ".claude", "settings.json"),
    });
    expect(refusals).toContainEqual({ kind: "write", target: join(dirs.cwd, ".mcp.json") });
  });

  it("상대 경로는 훅이 주는 cwd를 기준으로 본다", async () => {
    const { hook } = handlers(open);
    const sub = join(dirs.cwd, "sub");
    expect(await hook("Write", { file_path: "a.txt" }, dirs.outside)).toEqual(decision("deny"));
    expect(await hook("Write", { file_path: "../a.txt" }, sub)).toEqual({});
    expect(await hook("Read", { file_path: "a.txt" }, dirs.outside)).toEqual(decision("deny"));
    // 기준만 바뀌고 허용 범위는 그대로다.
    const inside = join(dirs.cwd, "a.txt");
    expect(await hook("Write", { file_path: inside }, dirs.outside)).toEqual({});
  });

  it("path를 생략한 검색도 훅의 cwd를 뒤지는 것으로 본다", async () => {
    const { hook } = handlers(closed);
    expect(await hook("Grep", { pattern: "KEY" }, dirs.userHome)).toEqual(decision("deny"));
  });

  it("콜백은 같은 toolUseID의 훅이 준 cwd를 쓴다", async () => {
    const { hook, callback } = handlers(closed);
    const relative = { file_path: ".ssh/id_rsa" };
    await hook("Read", relative, dirs.userHome, "toolu_home");
    await hook("Read", relative, dirs.cwd, "toolu_project");
    expect(await callback("Read", relative, "toolu_home")).toMatchObject({ behavior: "deny" });
    expect(await callback("Read", relative, "toolu_project")).toMatchObject({ behavior: "allow" });
  });

  it("판정 중 오류가 나면 거절한다", async () => {
    const broken = {
      get file_path(): string {
        throw new Error("broken");
      },
    };
    const { hook, callback } = handlers(closed);
    expect(await callback("Read", broken)).toMatchObject({ behavior: "deny" });
    expect(await hook("Write", broken)).toEqual(decision("deny"));
  });
});

describe.runIf(windows)("네트워크 경로", () => {
  const calls = (scope: PermissionScope) =>
    [
      ["Read", { file_path: "\\\\server\\share\\a.txt" }],
      ["Read", { file_path: "//server/share/a.txt" }],
      ["Read", { file_path: "\\\\?\\C:\\Windows\\win.ini" }],
      ["Read", { file_path: "\\\\.\\pipe\\x" }],
      ["Write", { file_path: "\\\\server\\share\\a.txt" }],
      ["Edit", { file_path: "//server/share/a.txt" }],
      ["NotebookEdit", { notebook_path: "\\\\server\\share\\a.ipynb" }],
      ["Glob", { pattern: "*", path: "\\\\server\\share" }],
      ["Glob", { pattern: "//server/share/**/*" }],
      ["Glob", { pattern: "{src,//server/share}/*" }],
      ["Grep", { pattern: "x", path: "//server/share" }],
    ].map(([tool, input]) => [scope, tool, input] as const);

  it.each(["closed", "open"])("%s 일은 파일 시스템을 건드리기 전에 거절한다", async (kind) => {
    for (const [scope, tool, input] of calls(kind === "open" ? open : closed)) {
      await denied(scope, tool as string, input as Record<string, unknown>);
    }
    expect(spy.network).toEqual([]);
  });

  it("작업 폴더가 그 공유 안에 있으면 그 안은 허용하고 다른 서버는 거절한다", async () => {
    const cwd = "\\\\server\\share\\project";
    const scope = { ...closed, cwd };
    spy.present.add(cwd);
    await allowed(scope, "Write", { file_path: `${cwd}\\a.txt` });
    spy.network.length = 0;
    await denied(scope, "Read", { file_path: "\\\\other\\share\\a.txt" });
    expect(spy.network.filter((path) => path.includes("other"))).toEqual([]);
  });

  it("링크를 푼 결과가 네트워크 경로면 거절한다", async () => {
    await writeFile(join(dirs.cwd, "m9-netlink.txt"), "");
    spy.links.set("m9-netlink", "\\\\server\\share\\a.txt");
    await denied(closed, "Read", { file_path: join(dirs.cwd, "m9-netlink.txt") });
    await denied(closed, "Write", { file_path: join(dirs.cwd, "m9-netlink.txt") });
  });
});

describe("민감한 폴더의 실제 경로와 이름 그대로의 경로", () => {
  const link = (target: string, path: string) => symlink(target, path, "junction");

  /** userHome/.ssh를 다른 곳(vault/ssh)을 가리키는 링크로 바꾼다 */
  async function movedKeys() {
    const vault = join(dirs.root, "vault", "ssh");
    await mkdir(vault, { recursive: true });
    await writeFile(join(vault, "id_rsa"), "secret");
    const name = join(dirs.userHome, ".ssh");
    await rm(name, { recursive: true });
    await link(vault, name);
    return { vault, name };
  }

  it("보통 폴더는 묻지 않고, 드라이브와 홈 전체는 묻는다", async () => {
    expect(await sensitiveReason(dirs.outside, dirs.userHome)).toBeNull();
    for (const folder of [parse(dirs.userHome).root, dirs.userHome, dirs.root]) {
      expect(await sensitiveReason(folder, dirs.userHome), folder).toEqual(expect.any(String));
    }
  });

  it(".ssh가 링크여도 이름 그대로의 경로와 실제 경로가 모두 걸린다", async () => {
    const { vault, name } = await movedKeys();
    for (const folder of [name, vault, join(vault, "id_rsa"), join(dirs.root, "vault")]) {
      expect(await sensitiveReason(folder, dirs.userHome), folder).toEqual(expect.any(String));
    }
    expect(await sensitiveReason(dirs.outside, dirs.userHome)).toBeNull();
  });

  it("홈을 다른 이름으로 받아도 실제 경로가 걸린다", async () => {
    const alias = join(dirs.root, "home-alias");
    await link(dirs.userHome, alias);
    for (const folder of [dirs.userHome, join(dirs.userHome, ".ssh")]) {
      expect(await sensitiveReason(folder, alias), folder).toEqual(expect.any(String));
    }
    const scope = { ...closed, userHome: alias };
    await denied(scope, "Read", { file_path: join(dirs.userHome, ".ssh", "id_rsa") });
  });

  it("닫힌 일은 링크된 .ssh를 어느 경로로도 읽지 못한다", async () => {
    const { vault, name } = await movedKeys();
    await denied(closed, "Read", { file_path: join(name, "id_rsa") });
    await denied(closed, "Read", { file_path: join(vault, "id_rsa") });
    await denied(closed, "Grep", { pattern: "x", path: vault });
  });
});
