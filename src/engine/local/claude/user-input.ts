// SDK에 넘기는 입력 스트림. 열려 있는 동안 지시를 더 넣을 수 있고, 닫으면 claude가 할 일을 마치고 끝난다.
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

export class UserInput implements AsyncIterable<SDKUserMessage> {
  /** 넣은 메시지의 uuid. 이미 닫혔으면 넣지 않고 null. */
  push(_text: string): string | null {
    throw new Error("구현되지 않음: UserInput.push");
  }

  /** 이미 넣은 것은 전달된다. 여러 번 불러도 된다. */
  close(): void {
    throw new Error("구현되지 않음: UserInput.close");
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    throw new Error("구현되지 않음: UserInput 반복");
  }
}
