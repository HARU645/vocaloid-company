// 작업당 실행기 하나만 돌게 하는 잠금. 파이프를 열어 두기만 하고 통신에는 쓰지 않는다.
// 잡은 프로세스가 죽으면 운영체제가 바로 풀어 주므로 남은 잠금을 치울 일이 없다.
import { connect, createServer } from "node:net";

export interface Lock {
  release(): Promise<void>;
}

function address(jobId: string): string {
  // Linux의 추상 소켓(\0)도 프로세스가 죽으면 사라진다. 개발과 CI에서만 쓴다.
  return process.platform === "win32" ? `\\\\.\\pipe\\${jobId}` : `\0${jobId}`;
}

/** 다른 실행기가 잡고 있으면 null. */
export function acquireLock(jobId: string): Promise<Lock | null> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.destroy();
    });
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(null);
      else reject(error);
    });
    server.listen(address(jobId), () =>
      resolve({ release: () => new Promise((done) => server.close(() => done())) }),
    );
  });
}

/** 잡아 보지 않고 연결만 해 본다. 확인하느라 잡으면 막 뜬 실행기가 잠금을 못 잡고 끝날 수 있다. */
export function isLocked(jobId: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(address(jobId));
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) =>
      resolve(error.code !== "ENOENT" && error.code !== "ECONNREFUSED"),
    );
  });
}
