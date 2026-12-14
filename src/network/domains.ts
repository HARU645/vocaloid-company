// 지휘자가 연 도메인 목록을 검증하고 정규화한다. 엔진과 MCP 도구를 모르는 순수 함수다.
import { ToolError } from "../mcp/tool-result.js";

export const MAX_DOMAINS = 20;

/** 일꾼에게 열어 준 도메인. 정규화된 값이고, 빈 배열은 인터넷 꺼짐이다. */
export interface NetworkGrant {
  domains: string[];
}

const ADDRESS_PARTS = /:\/\/|[/:@?#\s]/;
const LABEL = /^[a-z0-9-]{1,63}$/;
const MAX_DOMAIN_LENGTH = 253;

function normalize(raw: string): string {
  const value = raw.trim().toLowerCase();
  return value.endsWith(".") ? value.slice(0, -1) : value;
}

function isWholeWeb(value: string): boolean {
  return value === "*" || (value.startsWith("*.") && !value.slice(2).includes("."));
}

function reject(message: string): never {
  throw new ToolError("invalid_network", message);
}

function check(value: string): void {
  if (value === "") {
    reject('도메인 목록에 빈 값 ""이 있습니다. 빈 항목을 빼고 도메인 이름만 적으세요.');
  }
  if (value.includes("*")) {
    if (isWholeWeb(value)) {
      reject(
        `"${value}"는 웹 전체를 여는 값이라 거절했습니다(파일을 쓸 수 있는 일꾼에게 웹 전체 접근을 줄 수 없음). 필요한 도메인 이름을 하나씩 적으세요.`,
      );
    }
    reject(
      `"${value}"에 와일드카드(*)가 있는데 와일드카드는 지원하지 않습니다. 필요한 하위 도메인을 각각 적으세요.`,
    );
  }
  if (ADDRESS_PARTS.test(value)) {
    reject(
      `"${value}"는 도메인 이름이 아니라 주소 형식입니다. 프로토콜, 경로, 포트를 빼고 도메인 이름만 적으세요(예: docs.python.org).`,
    );
  }
  const labels = value.split(".");
  if (labels.length < 2) {
    reject(
      `"${value}"는 점으로 나뉜 조각이 2개 미만이라 도메인 이름으로 볼 수 없습니다. docs.python.org처럼 전체 도메인 이름을 적으세요.`,
    );
  }
  if (labels.every((label) => /^[0-9]+$/.test(label))) {
    reject(`"${value}"는 IP 주소인데 IP 주소는 지원하지 않습니다. 도메인 이름을 적으세요.`);
  }
  const labelsOk = labels.every(
    (label) => LABEL.test(label) && !label.startsWith("-") && !label.endsWith("-"),
  );
  if (!labelsOk || value.length > MAX_DOMAIN_LENGTH) {
    reject(
      `"${value}"는 도메인 이름 형식에 맞지 않습니다. 조각마다 영문 소문자, 숫자, 하이픈 1~63자(하이픈으로 시작하거나 끝나지 않음), 전체 ${MAX_DOMAIN_LENGTH}자 이하로 적으세요.`,
    );
  }
  // 마지막 조각에 숫자가 섞이면 IP 주소로 해석될 수 있다(예: 192.0.2.0x1 → 192.0.2.1, 2026-12-15 GPT 검토).
  if (!/^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(labels.at(-1) ?? "")) {
    reject(
      `"${value}"의 마지막 조각(최상위 도메인)이 영문자가 아니라서 IP 주소로 해석될 수 있습니다. com, org처럼 영문자로 끝나는 도메인 이름을 적으세요.`,
    );
  }
}

export function parseDomains(input: readonly string[] | undefined): NetworkGrant {
  if (input === undefined) return { domains: [] };
  const domains: string[] = [];
  for (const raw of input) {
    const value = normalize(raw);
    check(value);
    if (!domains.includes(value)) domains.push(value);
  }
  if (domains.length > MAX_DOMAINS) {
    reject(
      `도메인이 ${domains.length}개로 최대 ${MAX_DOMAINS}개를 넘었습니다. 꼭 필요한 도메인만 남겨 ${MAX_DOMAINS}개 이하로 줄이세요.`,
    );
  }
  return { domains };
}
