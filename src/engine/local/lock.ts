// 이름 하나에 프로세스 하나만 잡는 잠금(작업마다 실행기 하나, model마다 gemini-api 하나 등). 파이프를 열어 두기만 하고 통신에는 쓰지 않는다.
// 잡은 프로세스가 죽으면 운영체제가 바로 풀어 주므로 남은 잠금을 치울 일이 없다.
import { connect, createServer } from "node:net";

export interface Lock {
  release(): Promise<void>;
}

function address(name: string): string {
  // Linux의 추상 소켓(\0)도 프로세스가 죽으면 사라진다. 개발과 CI에서만 쓴다.
  return process.platform === "win32" ? `\\\\.\\pipe\\${name}` : `\0${name}`;
}

/** 다른 실행기가 잡고 있으면 null. */
export function acquireLock(name: string): Promise<Lock | null> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.destroy();
    });
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(null);
      else reject(error);
    });
    server.listen(address(name), () =>
      resolve({ release: () => new Promise((done) => server.close(() => done())) }),
    );
  });
}

/** 잡아 보지 않고 연결만 해 본다. 확인하느라 잡으면 막 뜬 실행기가 잠금을 못 잡고 끝날 수 있다. */
export function isLocked(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(address(name));
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) =>
      resolve(error.code !== "ENOENT" && error.code !== "ECONNREFUSED"),
    );
  });
}
