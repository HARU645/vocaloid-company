// 일꾼 CLI 자동 업데이트가 지휘자에게 남기는 알림. 업데이트 프로그램이 쓰고 MCP 서버가 읽는다.
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { isMissing, readJson, writeWhole } from "./engine/local/job-store.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** 이만큼 확인에 성공하지 못하면 알린다. 짧은 실패는 PC가 꺼졌거나 인터넷이 끊긴 흔한 경우다. */
const STALE_DAYS = 7;

export interface UpdateRecord {
  /** 하루에게 알릴 것. 없으면 null */
  message: string | null;
  /** 새 버전이 있는지 마지막으로 확인한 시각 */
  checkedAt: string;
  /** 그 뒤의 확인이 실패한 이유 */
  lastError: string | null;
}

export class NoticeStore {
  private readonly dir: string;

  constructor(companyHome: string) {
    this.dir = join(companyHome, "notices");
  }

  read(cli: string): Promise<UpdateRecord | null> {
    return readJson<UpdateRecord>(join(this.dir, `${cli}.json`));
  }

  async write(cli: string, record: UpdateRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeWhole(join(this.dir, `${cli}.json`), `${JSON.stringify(record, null, 2)}\n`);
  }

  /** 지금 알릴 것들. 알림을 못 읽어도 일은 맡길 수 있어야 하므로 던지지 않는다. */
  async list(now = Date.now()): Promise<string[]> {
    try {
      const files = (await readdir(this.dir)).filter((name) => name.endsWith(".json")).sort();
      const notices: string[] = [];
      for (const file of files) {
        const cli = file.slice(0, -".json".length);
        const record = await this.read(cli);
        if (!record) continue;
        if (record.message !== null) notices.push(record.message);
        const days = Math.floor((now - Date.parse(record.checkedAt)) / DAY_MS);
        if (days >= STALE_DAYS) notices.push(staleNotice(cli, days, record.lastError));
      }
      return notices;
    } catch (error) {
      if (isMissing(error)) return [];
      return ["일꾼 CLI 업데이트 알림을 읽지 못했습니다. 하루에게 알리세요."];
    }
  }
}

function staleNotice(cli: string, days: number, lastError: string | null): string {
  const cause = lastError !== null ? `(마지막 오류: ${lastError})` : "";
  return `${cli} 자동 업데이트가 ${days}일째 새 버전을 확인하지 못했습니다${cause}. PC의 저장소에서 npm run update:${cli}를 실행해 보라고 하루에게 알리세요.`;
}
