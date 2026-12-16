import { describe, expect, it } from "vitest";
import {
  CANCELLED_LABEL_KEY,
  fromPaseoProvider,
  NETWORK_LABEL_KEY,
  networkLabelValue,
  planWorker,
  readNetworkLabel,
  steerRefusal,
  toPaseoProvider,
  unsupervisedModeRefusal,
  WORKER_PROVIDERS,
  withCancelledLabel,
} from "../src/engine/paseo/mapping.js";
import type { NetworkGrant } from "../src/engine/types.js";

const cwd = "D:\\work\\review";
const offline: NetworkGrant = { domains: [] };
const online: NetworkGrant = { domains: ["docs.python.org", "a.com"] };

describe("일꾼 전용 공급자", () => {
  it("6.1절: codex와 claude만 일꾼 전용 이름으로 왕복 변환한다", () => {
    const providers = { codex: "vc-codex", claude: "vc-claude" };
    expect(WORKER_PROVIDERS).toEqual(providers);
    for (const [name, worker] of Object.entries(providers)) {
      expect(toPaseoProvider(name)).toBe(worker);
      expect(fromPaseoProvider(worker)).toBe(name);
    }
  });

  it.each(["antigravity", "vc-other", "constructor"])(
    "6.1절: 미등록 이름 %s는 보낼 때 null이고 읽을 때 원래 이름이다",
    (name) => {
      expect(toPaseoProvider(name)).toBeNull();
      expect(fromPaseoProvider(name)).toBe(name);
    },
  );
});

describe("planWorker", () => {
  it("6.3절: codex는 검색·네트워크를 끄고 작업 폴더에만 쓰며 권한 상승은 사람에게 묻고 toolPolicy를 생략한다", () => {
    const plan = planWorker("codex", cwd, offline);
    expect(plan).toEqual({
      ok: true,
      providerOptions: {
        web_search: "disabled",
        approval_policy: "on-request",
        sandbox_mode: "workspace-write",
        sandbox_workspace_write: { writable_roots: [cwd], network_access: false },
      },
    });
    expect(plan).not.toHaveProperty("toolPolicy");
  });

  it("6.3절: codex에 도메인을 요청하면 거절한다", () => {
    expect(planWorker("codex", cwd, online)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/\S/),
    });
  });

  function claudePlan(network: NetworkGrant) {
    const plan = planWorker("claude", cwd, network);
    if (!plan.ok) throw new Error(plan.reason);
    // 묻는 요청이 하나라도 남으면 Paseo 승인 알림이 다시 뜬다.
    expect(plan.toolPolicy?.unmatched).toBe("deny");
    expect(plan.toolPolicy?.denyMessage).toMatch(/마지막 답변/);
    return plan;
  }

  it("6.3절: claude는 도메인을 열지 않으면 셸만 미리 허락한다", () => {
    const plan = claudePlan(offline);
    expect(plan.providerOptions).toEqual({});
    expect(plan.toolPolicy?.preapproved).toEqual([
      { kind: "tool", name: "Bash" },
      { kind: "tool", name: "PowerShell" },
    ]);
  });

  it("6.3절: claude는 도메인을 열면 순서대로 WebFetch만 허락하고 셸을 뺀다", () => {
    const plan = claudePlan(online);
    expect(plan.providerOptions).toEqual({
      disallowedTools: ["Bash", "PowerShell", "Monitor"],
      settings: {
        permissions: { allow: ["WebFetch(domain:docs.python.org)", "WebFetch(domain:a.com)"] },
      },
    });
    expect(plan.toolPolicy?.preapproved).toEqual([]);
  });

  it.each(["antigravity", "unknown"])("6.2·6.3절: 인터넷이 꺼져도 %s는 거절한다", (provider) => {
    expect(planWorker(provider, cwd, offline)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/\S/),
    });
  });
});

describe("네트워크 라벨", () => {
  it("6.4절: 도메인 순서를 지켜 쉼표로 연결하고 같은 값으로 읽는다", () => {
    expect(NETWORK_LABEL_KEY).toBe("vocaloid-company-network");
    const value = networkLabelValue(online);
    expect(value).toBe("docs.python.org,a.com");
    expect(readNetworkLabel({ [NETWORK_LABEL_KEY]: value })).toEqual(online);
  });

  it("6.4절: 라벨 목록이나 네트워크 키가 없으면 기록 없음으로 읽는다", () => {
    expect(readNetworkLabel(undefined)).toBeNull();
    expect(readNetworkLabel({ "vocaloid-company": "job" })).toBeNull();
  });

  it("6.4절: 인터넷 꺼짐은 빈 문자열로 저장하고 빈 도메인 목록으로 읽는다", () => {
    expect(networkLabelValue(offline)).toBe("");
    expect(readNetworkLabel({ [NETWORK_LABEL_KEY]: "" })).toEqual({ domains: [] });
  });

  it.each(["docs.python.org,a.com", ""])(
    "6.4절: 중단과 재개 뒤에도 네트워크 라벨 %j가 남는다",
    (value) => {
      const labels = { "vocaloid-company": "job", "vocaloid-company-network": value };
      const cancelled = withCancelledLabel(labels, true);
      expect(cancelled).toMatchObject({
        [CANCELLED_LABEL_KEY]: "true",
        "vocaloid-company-network": value,
      });
      expect(withCancelledLabel(cancelled, false)).toMatchObject({
        [CANCELLED_LABEL_KEY]: "false",
        "vocaloid-company-network": value,
      });
    },
  );
});

describe("unsupervisedModeRefusal", () => {
  it.each([
    ["codex", "auto-review"],
    ["claude", "auto"],
  ])("6.5절: %s의 %s 모드는 자동 승인이라 거절한다", (provider, mode) => {
    expect(unsupervisedModeRefusal(provider, mode)).toContain(`"${mode}"`);
  });

  it.each([
    ["codex", "auto"],
    ["claude", "acceptEdits"],
    ["claude", "auto-review"],
    ["codex", "constructor"],
  ])("6.5절: %s의 %s 모드는 통과한다", (provider, mode) => {
    expect(unsupervisedModeRefusal(provider, mode)).toBeNull();
  });
});

describe("steerRefusal (2026-12-15 GPT 검토)", () => {
  it("잠금 설정으로 시작한 일은 통과한다", () => {
    expect(
      steerRefusal({
        provider: "vc-codex",
        labels: { [NETWORK_LABEL_KEY]: "" },
        currentModeId: "auto",
      }),
    ).toBeNull();
  });

  it.each([
    [
      "기본 공급자",
      { provider: "codex", labels: { [NETWORK_LABEL_KEY]: "" }, currentModeId: "auto" },
    ],
    ["네트워크 라벨 없음", { provider: "vc-codex", labels: {}, currentModeId: "auto" }],
    ["Gemini", { provider: "antigravity", labels: {}, currentModeId: "default" }],
    [
      "자동 승인 모드",
      { provider: "vc-codex", labels: { [NETWORK_LABEL_KEY]: "" }, currentModeId: "auto-review" },
    ],
  ])("%s는 거절한다", (_name, agent) => {
    expect(steerRefusal(agent)).toMatch(/\S/);
  });
});
