import { describe, expect, it } from "vitest";
import { ToolError } from "../src/mcp/tool-result.js";
import { MAX_DOMAINS, parseDomains } from "../src/network/domains.js";

function rejection(domains: string[]) {
  try {
    parseDomains(domains);
  } catch (error) {
    expect(error).toBeInstanceOf(ToolError);
    expect(error).toMatchObject({ code: "invalid_network" });
    return (error as ToolError).message;
  }
  throw new Error(`거절해야 할 도메인 목록을 허용함: ${JSON.stringify(domains)}`);
}

function quotedRejection(value: string) {
  const message = rejection(["docs.python.org", value]);
  const quotes = [`"${value}"`, `'${value}'`, `“${value}”`, `‘${value}’`];
  expect(quotes.some((quoted) => message.includes(quoted))).toBe(true);
  return message;
}

describe("parseDomains", () => {
  const label = "a".repeat(63);
  const longest = [label, label, label, "b".repeat(61)].join(".");
  const twenty = Array.from({ length: 20 }, (_, index) => `site${index}.org`);

  it("2절: 생략과 빈 목록은 인터넷을 끈다", () => {
    expect(parseDomains(undefined)).toEqual({ domains: [] });
    expect(parseDomains([])).toEqual({ domains: [] });
  });

  it("2절: 공백·대문자·끝점을 정규화한 뒤 중복을 없애고 첫 등장 순서를 지킨다", () => {
    expect(
      parseDomains(["  Docs.Python.ORG.  ", "a.com", "docs.python.org", "Z-2.net", " A.COM."]),
    ).toEqual({ domains: ["docs.python.org", "a.com", "z-2.net"] });
  });

  it("2절: 조각 63자와 전체 253자를 허용한다", () => {
    expect(parseDomains([longest])).toEqual({ domains: [longest] });
  });

  it("2절: 정규화와 중복 제거 후 20개까지 허용한다", () => {
    expect(MAX_DOMAINS).toBe(20);
    expect(parseDomains([...twenty, " SITE0.ORG. "])).toEqual({ domains: twenty });
  });

  it("2절: 서로 다른 도메인 21개를 거절한다", () => {
    rejection([...twenty, "another.org"]);
  });

  it.each([
    "",
    "a*.com",
    "https://a.com",
    "a.com/path",
    "a.com:443",
    "user@a.com",
    "a.com?x",
    "a.com#x",
    "a b.com",
    "localhost",
    "com",
    "1.2.3.4",
    "12.34",
    "192.0.2.0x1",
    "abc.123",
    "a..com",
    "a_b.com",
    "-a.com",
    "a-.com",
    `${label}a.com`,
    `${longest}b`,
  ])("2절: 잘못된 값 %j을 거절하고 오류에 따옴표로 표시한다", (value) => {
    quotedRejection(value);
  });

  it("2절: 공백만 남거나 끝점을 하나 뗀 뒤에도 빈 조각이 있으면 거절한다", () => {
    rejection(["   "]);
    rejection(["a.com.."]);
  });

  it.each(["*", "*.com"])(
    "2절: 웹 전체 요청 %s와 하위 도메인 와일드카드의 거절 사유가 다르다",
    (all) => {
      const wildcard = "*.python.org";
      const wholeWeb = quotedRejection(all);
      const subdomains = quotedRejection(wildcard);
      expect(wholeWeb.replaceAll(all, "<domain>")).not.toBe(
        subdomains.replaceAll(wildcard, "<domain>"),
      );
    },
  );
});
