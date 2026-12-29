# Gemini Web for VS Code (비공식 확장)

[gemini.google.com](https://gemini.google.com) 웹 세션(무료 / Google AI Pro / Ultra 구독)을
VS Code Copilot Chat의 모델 선택 목록에 올리는 확장입니다. API 키 없이, 브라우저에 로그인한
그 계정 그대로 Gemini 웹 모델을 VS Code에서 대화형으로 사용할 수 있습니다.

> M365 Copilot을 VS Code에 연결하는 방식(M365CopilotVSCode)의 Gemini판입니다.
> **비공식 프로젝트**이며 Google과 제휴·보증 관계가 없습니다. Gemini 웹 자동화는 Google
> 이용약관에 저촉될 수 있으니 사용 책임은 사용자에게 있습니다. 모델 헤더/프로토콜은
> 예고 없이 바뀔 수 있습니다.

## 구성

```
gemini_vscode/
├── packages/core/   Gemini 웹 프로토콜 코어 (토큰 파싱, StreamGenerate 요청/응답 파싱, 모델 카탈로그)
├── vscode/          VS Code 확장 (LanguageModelChatProvider + 로컬 서버 + Accounts 메뉴)
└── browser/         Chrome 확장 (MV3) — 쿠키 동기화 + 릴레이 실행
```

- VS Code 확장은 `vscode.lm.registerLanguageModelChatProvider`로 모델을 등록합니다.
  Copilot Chat 모델 피커에서 "Gemini Web" 모델을 고르면 됩니다.
- Chrome 확장은 `__Secure-1PSID` / `__Secure-1PSIDTS` 쿠키와 페이지의 부트스트랩 값
  (SNlM0e 등)을 **127.0.0.1 루프백 서버**로 VS Code에 보냅니다. 별도 페어링 설정 없이
  확장이 후보 포트(47831~47833)의 `/health`를 확인해 서버를 자동 발견합니다 (M365 방식).
  세션 비밀값은 VS Code SecretStorage(운영체제 키체인)에만 저장됩니다.
- 전송 방식(`geminiWeb.transport`):
  - `auto` (기본): Chrome 릴레이가 연결돼 있으면 Chrome 프로세스에서 요청을 실행하고,
    아니면 VS Code가 동기화된 쿠키로 직접 호출합니다.
  - `relay`: 항상 Chrome에서 실행합니다. (Google이 쿠키 세션을 기기/브라우저에 묶기 시작한
    형태의 정책 변경에도 가장 강합니다.)
  - `direct`: 항상 VS Code에서 쿠키로 직접 호출합니다.

## 설치

요구 사항: Node ≥ 20 (빌드 시), VS Code ≥ 1.104, Chrome/Edge.

```bash
npm install
npm run build
bash scripts/package.sh   # releases/gemini-web-vscode.vsix + releases/gemini-web-chrome.zip 생성
```

- VS Code: `code --install-extension releases/gemini-web-vscode.vsix`
- Chrome: `chrome://extensions` → 개발자 모드 → "압축해제된 확장 프로그램을 로드합니다" →
  `browser/dist` 선택 (또는 zip을 풀어서 선택)

## 사용법

1. VS Code 확장과 Chrome 확장(둘 다 설치)만 있으면 됩니다. 토큰 복사·붙여넣기 같은
   페어링 절차는 없습니다.
2. VS Code를 켜 둔 채 gemini.google.com에 로그인하면 쿠키가 자동으로 동기화됩니다.
   VS Code를 나중에 켜도 확장이 주기적으로 다시 찾아 동기화합니다.
   (팝업의 **VS Code에 동기화** 클릭, 또는 명령 **Gemini Web: Sign in with Browser**로도 가능)
3. Copilot Chat을 열고 모델 피커에서 Gemini 모델을 선택해 대화합니다.
4. 연결 확인: **Gemini Web: Test Connection**
5. Chrome 확장 팝업의 **Google 계정** 목록에서 브라우저에 로그인된 다른 Google 계정을
   선택하면 해당 계정 기준으로 토큰을 다시 받아 VS Code에 동기화합니다. **다른 계정 추가…**로
   Google 계정 선택 창을 열어 계정을 추가할 수도 있습니다.

Chrome 확장이 없으면 **Gemini Web: Paste Session Cookies**로 `__Secure-1PSID` 값을 직접
붙여넣어도 됩니다 (DevTools → Application → Cookies).

AI Studio API 키(`Gemini Web: Set Gemini API Key`)를 넣으면 공식 API 모델
(Gemini 2.5 Flash/Pro 등)도 모델 피커에 함께 나타납니다.

Copilot Chat **Agent 모드에서는 도구 호출(tool use)도 동작합니다.** 웹/API 채팅에는
네이티브 function-calling이 없으므로, VS Code가 이번 턴에 제공하는 도구 목록
(`options.tools`)을 프롬프트에 설명하고 모델이 도구 이름의 fenced block으로 호출하면
그것을 `LanguageModelToolCallPart`로 변환해 VS Code가 실제로 실행합니다
(M365 Copilot VS Code 확장의 텍스트 프로토콜 방식 참조). 도구 결과는 다음 요청의
`<tool_response>` 블록으로 모델에 전달됩니다.

**태스크 세션(Chat sessions)**도 지원합니다. Copilot Chat의 세션 목록에서
“Gemini Web” 타입으로 새 세션을 시작하면, Gemini Web 모델(Gemini Auto 기본값)과
주고받은 대화가 세션별로 저장되어 재개할 수 있습니다. 내부적으로 제안 API
(`chatSessionsProvider`)를 사용하므로, 해당 API가 없는 VS Code에서는 세션 목록에
나타나지 않고 일반 모델 피커만 동작합니다. v1은 텍스트 전용이라 세션 안에서는
도구 호출을 하지 않습니다.

## 모델

| 모델 | 티어 | 비고 |
| --- | --- | --- |
| Gemini Helium / Neon / Carbon / Argon | 무료 웹 | gemini.google.com 웹 피커의 Gemini 4 계열 (무료 계정은 Helium으로 응답할 수 있음) |
| Gemini Auto / 3 Flash / Flash Thinking / Pro | 무료 웹 | gemini.google.com 계정 한도 적용 |
| Gemini 3 Flash·Pro·Flash Lite (AI Pro) | Google AI Pro | 프리미엄 헤더 |
| Gemini 3 Flash·Pro (AI Ultra) | Google AI Ultra | 프리미엄 헤더 |
| Gemini Helium / 4 Neon / 4 Carbon / 4 Hydrogen / 3.5 Flash Lite / 2.5 Flash·Pro / 2.0 Flash (API key) | 공식 API | AI Studio 키 필요 |

## 설정

| 설정 | 기본값 | 설명 |
| --- | --- | --- |
| `geminiWeb.transport` | `auto` | `auto` / `direct` / `relay` |
| `geminiWeb.port` | `47831` | 루프백 로컬 서버 기본 포트 (바쁘면 다음 포트로 폴백, 확장이 자동 발견) |
| `geminiWeb.hl` | `""` | Gemini 언어 (`""`면 계정 언어) |
| `geminiWeb.maxTranscriptChars` | `120000` | 1회 요청에 보내는 대화 기록 최대 문자 |

## 보안 메모

- 서버는 `127.0.0.1`에만 바인딩됩니다. 공유 비밀값 대신, 확장은 `/health`의
  `service` 마커로 서버를 확인하고, 서버는 확장 Origin(`chrome-extension://` 등)만
  허용합니다. 웹 페이지가 브라우저를 거쳐 세션을 덮어쓸 수는 없지만, Origin 없는
  로컬 프로세스 호출은 신뢰 전제이므로 공용 머신에서는 주의하세요.
- 쿠키·API 키는 VS Code SecretStorage에만 저장됩니다. 설정 파일이나 로그에 쓰지 않습니다.
- **Gemini Web: Sign Out**을 실행하면 저장된 세션 정보가 모두 삭제됩니다.

## 한계 (v0.9)

- 이미지 입력은 아직 미지원입니다 (웹 업로드 프로토콜이 별도라 첨부는 플레이스홀더로 표시).
- 태스크 세션은 텍스트 전용입니다 (세션 내 도구 호출·첨부·모델 교체는 후속 과제).
- Gemini 웹 사용 한도는 웹 계정의 한도를 그대로 따릅니다 (1037 에러 = 한도 초과).

## 개발

```bash
npm run build       # core → vscode → browser
npm run typecheck
npm test            # core 단위 테스트 (프로토콜 파싱 픽스처 포함)
bash scripts/package.sh
```

`vX.Y.Z` 태그를 푸시하면 GitHub Actions가 `.vsix`와 Chrome zip을 릴리스에 첨부합니다.

## English summary

Unofficial VS Code extension that brings your gemini.google.com session (Free / AI Pro /
Ultra) into Copilot Chat as language models, plus a Chrome MV3 companion that syncs the
session cookies over a loopback server it discovers automatically (no pairing secret,
health-checked ports and an extension-Origin allowlist, like the M365 companion) and can relay requests through
Chrome. The browser extension popup can list and switch between multiple signed-in Google
accounts (tokens are re-fetched for the selected account's `/u/<index>/` session and synced to
VS Code). An optional AI Studio API-key mode uses the official Gemini API. Not affiliated with
Google; use at your own risk and responsibility under Google's terms.
