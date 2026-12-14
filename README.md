# vocaloid-company

Claude 앱과 ChatGPT 앱에서 부르는 MCP 서버. 대화 중인 Claude나 GPT가 지휘자가 되어, PC에서 도는 Claude Code, Codex, Gemini 일꾼에게 역할을 나눠 일을 맡긴다.

- 역할(모델, 권한, 지시문, 지휘용 메모)을 정해 두고 맡기기
- 서로 다른 일을 동시에, 또는 같은 일을 여러 명에게
- 작업마다 열 인터넷 도메인을 지정

엔진은 [Paseo](https://github.com/getpaseo/paseo) 데몬을 쓴다. 현재 M1(일 하나 맡기기)까지 끝났다. 계획은 [docs/milestones.md](docs/milestones.md), 방향은 [docs/intent.md](docs/intent.md).

## 개발

Node 22 이상.

```sh
npm install
npm run check
```

## Claude Code에 붙이기 (로컬 stdio)

Paseo 앱이 켜져 있어야 한다. 데몬 주소가 기본값(`ws://127.0.0.1:6767/ws`)과 다르면 `PASEO_URL`, 비밀번호가 있으면 `PASEO_PASSWORD`를 넘긴다.

```sh
npm run build
claude mcp add vocaloid-company -- node D:/haru/claude_code_project/vocaloid-company/dist/main.js
```

도구는 네 개다.

| 도구 | 하는 일 |
| --- | --- |
| `assign` | 일꾼 하나에게 일을 맡기고 바로 작업 ID를 돌려준다 |
| `status` | 상태(running, needs_permission, done, failed, cancelled)와 공급자 능력 |
| `result` | 끝난 일의 마지막 답변. 기다리지 않는다 |
| `cancel` | 진행 중인 일을 중단한다 |
