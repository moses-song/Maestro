# 소스에서 실행하기

[Windows 앱 다운로드](../README.md#windows에서-시작하기) · [업무 사용법](./guide.md) · [문제 해결](./troubleshooting.md)

## macOS · Linux · Windows

1. [소스 ZIP](https://github.com/moses-song/Maestro/archive/refs/heads/main.zip)을 모두 풉니다.
2. [Node.js 24.24.0 이상과 npm](https://nodejs.org/en/download)을 준비합니다. 이전 24.x에는 Windows에서 한글 경로를 지울 때 Node가 종료되는 버전이 있습니다.
3. 프로젝트 폴더에서 아래 명령 중 하나를 실행합니다. 처음에는 패키지 설치와 빌드에 인터넷 연결이 필요합니다.
4. 터미널에 주소가 표시되면 해당 주소를 브라우저에 붙여넣으세요.

| 용도 | 명령 | 기본 주소 |
| --- | --- | --- |
| 체험 모드 | `npm run demo` | `http://127.0.0.1:4318` |
| 내 업무 | `npm start` | `http://127.0.0.1:4317` |

- 터미널을 열어 두고, 업무를 마친 뒤 `Ctrl + C`로 종료하세요.
- Windows PowerShell에서는 `npm.cmd`를 사용할 수 있습니다.
- macOS는 Finder, Linux는 `xdg-open`을 사용합니다. 그래픽 환경이 없으면 미리보기와 경로 복사를 이용하세요.
- WSL에서는 `C:\Users\...` 형식으로 입력한 프로젝트 경로를 `/mnt/c/Users/...`로 자동 변환합니다. 드라이브가 기본 위치(`/mnt`)에 연결되어 있어야 합니다.

<details>
<summary>기존 Windows 명령 파일 사용 방법</summary>

| 파일 | 동작 |
| --- | --- |
| `Start-Maestro.cmd` | 필요한 런타임과 패키지를 준비한 뒤 기본 브라우저에서 실제 업무 열기 |
| `Demo-Maestro.cmd` | 예시 서버를 시작하고 브라우저에서 체험 모드 열기 |
| `Stop-Maestro.cmd` | 같은 폴더의 실제 업무 서버 종료. 실행·승인 대기·대기열에 업무가 있으면 보류 |

Node.js와 npm이 없으면 공식 배포본을 받아 SHA-256을 확인하고 `.local/runtime`에 준비합니다.

| 문제 | 확인할 항목 |
| --- | --- |
| 준비 중 멈춤 | 쓰기 가능한 로컬 경로, Node.js 다운로드와 npm 레지스트리 연결, `.local/maestro.log` |
| 포트 충돌 | 이전 서버 종료. 업무 포트는 명령 파일의 `MAESTRO_PORT`, 터미널 실행의 `PORT`로 조정 |
| 계정 연결 | `codex --version` 또는 `claude --version` 확인 후 [연결 문제 해결](./troubleshooting.md) 참고 |

</details>

## 설치와 검증

| 명령 | 확인하는 범위 |
| --- | --- |
| `npm run setup` | 필요한 의존성 설치와 빌드 |
| `npm test` | 모의 통신, 상태 전환, 승인, 로컬 HTTP, 체험 모드 시작과 종료 |
| `npm run check:codex` | 실제 계정 로그인 상태, 모델 목록, 세션 수와 기록 형식 |
| `npm run package:win` | Windows에서 실행용 ZIP 생성. .NET Framework 컴파일러와 런타임 다운로드 필요 |

### Windows 배포판 검증

Windows PowerShell 또는 PowerShell에서 실행합니다. `-Smoke`는 WebView2가 있는 x64 PC에서 별도 테스트 앱으로 화면 전환을 검사합니다.

```powershell
.\desktop\build.ps1 -Arch x64 -Smoke
.\desktop\verify.ps1 -Zip release\Maestro-Windows-x64.zip
.\desktop\build.ps1 -Arch arm64
.\desktop\verify.ps1 -Zip release\Maestro-Windows-arm64.zip
```

`release/`에 아키텍처별 ZIP과 체크섬을 생성합니다. ARM64는 파일 구성과 바이너리 아키텍처를 검사합니다. 일반 사용자에게는 [공식 릴리스 링크](https://github.com/moses-song/Maestro/releases/latest)를 공유하세요.

<details>
<summary>선택 사항 · 실제 모델 사용량이 발생하는 검증</summary>

| 명령 | 사용 범위 |
| --- | --- |
| `node scripts/smoke.ts --live` | 임시 세션에서 응답 1회 |
| `node scripts/check-harness.ts --live` | 임시 폴더에서 실행·검토·자료 충돌 판정·보고서 저장. 모델 호출 3회 |
| `node scripts/check-resume.ts --live` | 응답 2회와 기록 복원 확인. 테스트 세션만 보관 |

</details>

## 선택 사항 · Android USB 연결

고정 포트로 실행하는 **소스 실행판**에서 사용할 수 있습니다. 휴대폰 실기기에서는 검증하지 않았습니다.

준비물은 [Android Platform Tools와 USB 디버깅](https://developer.android.com/develop/ui/views/layout/webapps/access-local-server)이 허용된 신뢰할 수 있는 기기 한 대입니다.

| 순서 | 동작 |
| --- | --- |
| ① | PC에서 `npm start` 후 `adb -d reverse --list`로 기존 규칙 확인 |
| ② | 기기의 4317 포트가 비어 있으면 `adb -d reverse tcp:4317 tcp:4317` 실행 |
| ③ | 휴대폰에서 `http://127.0.0.1:4317` 입력 |
| ④ | 사용 후 `adb -d reverse --remove tcp:4317`로 해당 규칙만 해제 |

연결 중에는 휴대폰의 다른 앱에서도 해당 포트에 접근할 수 있습니다.
