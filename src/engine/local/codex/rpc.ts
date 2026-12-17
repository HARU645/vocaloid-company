// app-server와 주고받는 JSON-RPC. 한 줄에 메시지 하나다. 메시지의 뜻과 프로세스는 모른다.
import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { type RpcId, rpcMessage } from "./protocol.js";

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
  /** 전송을 더 할 수 없다. stdout에 남아 있는 알림은 close까지 읽는다. */
  onDisconnect?: () => void;
  /** 받은 줄 원문과, 서버 요청에 우리가 보낸 답 */
  onRaw: (line: string) => void;
}

const ignoreLateError = () => undefined;

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class RpcClient {
  private readonly lines: Interface;
  private readonly pending = new Map<RpcId, Pending>();
  private nextId = 1;
  private disconnected: Error | null = null;
  private closed = false;

  constructor(private readonly options: RpcOptions) {
    this.lines = createInterface({ input: options.input, crlfDelay: Infinity });
    this.lines.on("line", this.receive);
    this.lines.on("error", this.fail);
    this.lines.on("close", this.disconnect);
    // readline은 EOF에서 자체 error 리스너를 뗀다. 남은 출력을 기다리는 동안에도 보호한다.
    options.input.on("error", this.fail);
    options.input.on("close", this.disconnect);
    options.output.on("error", this.fail);
    options.output.on("finish", this.disconnect);
    options.output.on("close", this.disconnect);
  }

  /** 오류 응답이면 RpcError, 답이 오기 전에 연결이 끊기면 일반 Error로 실패한다. */
  request<T>(method: string, params: unknown): Promise<T> {
    if (this.disconnected) return Promise.reject(this.disconnected);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.send({ method, params });
  }

  private readonly fail = (error: Error) => {
    if (this.disconnected) return;
    this.disconnected = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    if (!this.closed) {
      if (this.options.onDisconnect) this.options.onDisconnect();
      else this.close(error);
    }
  };
  private readonly disconnect = () => this.fail(new Error("Codex와의 연결이 끊겼습니다."));

  /** 답을 기다리는 요청을 모두 실패시키고 더 보내지 않는다. 여러 번 불러도 된다. */
  close(reason: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.fail(reason);
    this.lines.off("line", this.receive);
    this.lines.off("error", this.fail);
    this.lines.off("close", this.disconnect);
    this.lines.close();
    this.options.input.off("error", this.fail);
    this.options.input.off("close", this.disconnect);
    this.options.output.off("error", this.fail);
    this.options.output.off("finish", this.disconnect);
    this.options.output.off("close", this.disconnect);
    // 파이프를 닫은 뒤에도 대기 중이던 쓰기의 EPIPE가 올 수 있다.
    this.options.input.on("error", ignoreLateError);
    this.options.output.on("error", ignoreLateError);
  }

  private send(message: object, reply = false): void {
    if (this.disconnected) return;
    try {
      const line = JSON.stringify(message);
      this.options.output.write(`${line}\n`);
      if (reply) this.options.onRaw(line);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private readonly receive = (line: string): void => {
    if (this.closed) return;
    this.options.onRaw(line);
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    const msg = rpcMessage.safeParse(value).data;
    if (!msg) return;
    const { id, method, params, error } = msg;
    const hasId = typeof id === "string" || typeof id === "number";
    // 서버와 클라이언트가 같은 번호를 쓸 수 있어 method를 먼저 본다.
    if (typeof method === "string") {
      if (hasId && !this.disconnected) void this.answer(id, method, params);
      else if (id === undefined) this.options.onNotification(method, params);
      return;
    }
    if (!hasId || "method" in msg) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    if (error) {
      pending.reject(new RpcError(error.code, error.message));
    } else if ("result" in msg) {
      pending.resolve(msg.result);
    } else return;
    this.pending.delete(id);
  };

  private async answer(id: RpcId, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.options.onRequest(method, params);
      this.send({ id, result: result ?? null }, true);
    } catch (error) {
      const code = error instanceof RpcError ? error.code : -32603;
      const message = error instanceof Error ? error.message : String(error);
      this.send({ id, error: { code, message } }, true);
    }
  }
}
