// Cloudflare Access가 서명한 JWT 검증. 로그인은 Access가 처리하고, 여기서는 Access를 거치지 않은 요청과
// 정책 실수로 통과한 다른 사람을 막는다.
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";
import type { HttpConfig } from "./config.js";

export const ACCESS_HEADER = "cf-access-jwt-assertion";

/** 허용한 사람의 요청이면 끝나고, 아니면 던진다. */
export type AccessVerifier = (token: string | null) => Promise<void>;

type AccessConfig = Pick<HttpConfig, "access_team_domain" | "access_audience" | "allowed_email">;

export function createAccessVerifier(
  config: AccessConfig,
  keys: JWTVerifyGetKey = createRemoteJWKSet(
    new URL(`https://${config.access_team_domain}/cdn-cgi/access/certs`),
  ),
): AccessVerifier {
  const allowedEmail = config.allowed_email.toLowerCase();
  return async (token) => {
    if (!token) throw new Error("Access 서명이 없음");
    const { payload } = await jwtVerify(token, keys, {
      algorithms: ["RS256"],
      issuer: `https://${config.access_team_domain}`,
      audience: config.access_audience,
      requiredClaims: ["exp", "iat", "email"],
    });
    if (typeof payload.email !== "string" || payload.email.toLowerCase() !== allowedEmail) {
      throw new Error("허용하지 않은 이메일");
    }
  };
}
