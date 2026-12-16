// 사람이 시키지 않아도 나중에 실행될 수 있는 파일. 일꾼이 고쳤으면 지휘자가 따로 보게 한다.
const FOLDERS = new Set([
  ".agents",
  "_agents",
  ".agent",
  "_agent",
  ".claude",
  ".codex",
  ".gemini",
  ".vscode",
  ".husky",
  ".github",
]);
const FILES = new Set(["package.json", ".mcp.json"]);

export function isAutorunPath(path: string): boolean {
  const parts = path.toLowerCase().split("/");
  return FILES.has(parts.at(-1) ?? "") || parts.some((part) => FOLDERS.has(part));
}
