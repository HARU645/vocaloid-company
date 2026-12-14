# vocaloid-company

Claude 앱과 ChatGPT 앱에서 부르는 MCP 서버. 대화 중인 Claude나 GPT가 지휘자가 되어, PC에서 도는 Claude Code, Codex, Gemini 일꾼에게 역할을 나눠 일을 맡긴다.

- 역할(모델, 권한, 지시문, 지휘용 메모)을 정해 두고 맡기기
- 서로 다른 일을 동시에, 또는 같은 일을 여러 명에게
- 작업마다 열 인터넷 도메인을 지정

엔진은 [Paseo](https://github.com/getpaseo/paseo) 데몬을 쓴다. 현재 M0(뼈대) 단계다. 계획은 [docs/milestones.md](docs/milestones.md), 방향은 [docs/intent.md](docs/intent.md).

## 개발

Node 22 이상.

```sh
npm install
npm run check
```
