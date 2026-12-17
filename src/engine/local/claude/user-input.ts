// SDK에 넘기는 입력 스트림. 열려 있는 동안 지시를 더 넣을 수 있고, 닫으면 claude가 할 일을 마치고 끝난다.
import { randomUUID } from "node:crypto";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

export class UserInput implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = [];
  private closed = false;
  private wake?: () => void;

  /** 넣은 메시지의 uuid. 이미 닫혔으면 넣지 않고 null. */
  push(text: string): string | null {
    if (this.closed) return null;
    const uuid = randomUUID();
    this.queue.push({
      type: "user",
      uuid,
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      priority: "next",
    });
    this.wake?.();
    return uuid;
  }

  /** 중단 때는 SDK가 다음 입력을 기다리는 동안 프로세스부터 정리한다. */
  discard(): void {
    this.queue.length = 0;
  }

  /** 이미 넣은 것은 전달된다. 여러 번 불러도 된다. */
  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (true) {
      const message = this.queue.shift();
      if (message) yield message;
      else if (this.closed) return;
      else {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        delete this.wake;
      }
    }
  }
}
