// app-server와 주고받는 JSON-RPC. 한 줄에 메시지 하나다. 메시지의 뜻과 프로세스는 모른다.
import type { Readable, Writable } from "node:stream";

/** 상대가 돌려준 오류. 서버 요청을 처리하다 던지면 같은 모양의 오류로 답한다 */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export const METHOD_NOT_FOUND = -32601;

export interface RpcOptions {
  /** 상대의 stdout */
  input: Readable;
  /** 상대의 stdin */
  output: Writable;
  onNotification: (method: string, params: unknown) => void;
  /** 서버가 보낸 요청. 돌려준 값이 result가 된다. 서버의 id는 우리 요청의 id와 번호가 겹친다 */
  onRequest: (method: string, params: unknown) => Promise<unknown>;
  /** 받은 줄 원문과, 서버 요청에 우리가 보낸 답 */
  onRaw: (line: string) => void;
}

export class RpcClient {
  constructor(_options: RpcOptions) {}

  /** 오류 응답이면 RpcError, 답이 오기 전에 연결이 끊기면 일반 Error로 실패한다. */
  request<T>(_method: string, _params: unknown): Promise<T> {
    throw new Error("구현되지 않음: RpcClient.request");
  }

  notify(_method: string, _params?: unknown): void {
    throw new Error("구현되지 않음: RpcClient.notify");
  }

  /** 답을 기다리는 요청을 모두 실패시키고 더 보내지 않는다. 여러 번 불러도 된다. */
  close(_reason: Error): void {
    throw new Error("구현되지 않음: RpcClient.close");
  }
}
