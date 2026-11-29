# IntelligentCanvas Firebase DB 연동

이 브랜치는 운영 Hosting 버전 `ec61b382a5d6ca6c`과 운영 Functions 16개에 해당하는 DB 연동을 팀 `main`에 통합합니다. Firebase 프로젝트는 `ai-drawing-a9177`, Functions 리전은 `asia-northeast3`, 런타임은 Node.js 22입니다. 팀 `main`의 그림 도구, 분류 워커와 한국어 OCR 자산을 유지합니다.

## 데이터와 저장 흐름

| 구성 | 역할 |
|---|---|
| Firebase Authentication | 이메일 로그인과 UID로 작품과 로컬 작업을 분리합니다. |
| Cloud Firestore | UID별 작품 메타데이터, 서버 버전, 저장 요청 영수증과 계정·작품 편집 세션을 저장합니다. |
| Cloud Storage | 서버 확정본의 레이어 PNG를 저장합니다. 업로드와 다운로드는 Functions를 통해 제어합니다. |
| Cloud Functions | 권한과 버전을 검증하고 저장 준비, PNG 처리, 확정, 영수증 조회, 편집권 획득·반납을 처리합니다. |
| IndexedDB | `IntelligentCanvasLocal`에 작품과 레이어, PNG Blob, `artworkSync`, `syncQueue`, `recoveryDrafts`를 UID별로 보관합니다. |

1. 브라우저는 획과 레이어 변경을 IndexedDB에 기록하고 `localVersion`과 동기화 대기열을 갱신합니다.
2. 변경이 멈춘 뒤 15초가 지나거나 연속 작업의 최대 대기 시간에 도달하면 서버 저장을 시작합니다. 일시적인 연결 오류는 운영에 반영된 기존 재시도 정책을 따릅니다.
3. Functions는 편집 세션 증명, 요청 ID, 예상 서버 버전을 검증합니다. PNG와 메타데이터를 검증한 뒤 저장을 확정하고 요청 ID로 영수증을 남깁니다.
4. 클라이언트는 영수증과 버전을 확인하고 `ackLocalVersion`을 갱신합니다. 같은 요청의 응답을 잃으면 기존 영수증을 재사용합니다. 지원되는 복구 경로는 `reconcileArtworkSave`와 편집 세션의 상태를 함께 확인합니다.
5. 계정·작품 잠금으로 동시 편집을 제한합니다. 그림판의 `작품 목록` 이동은 로컬 저장 → 서버 저장·영수증 검증 → 잠금 반납 순서로 진행합니다. 실패하면 화면과 로컬 작업을 보존합니다. 탭 강제 종료와 주소창 이동에서는 가능한 로컬 저장을 시도하며 서버 잠금은 재진입 시 복구합니다.

## 로컬 개발

Node.js 22와 Firebase CLI, Firestore Emulator용 Java가 필요합니다. 아래 명령은 PowerShell 기준입니다.

```powershell
npm ci
npm --prefix functions ci
Copy-Item .env.example .env.local
firebase emulators:start --only auth,firestore,storage,functions --project ai-drawing-a9177 --config firebase.json
```

Emulator가 준비되면 다른 터미널에서 `npm run dev -- --host 127.0.0.1`을 실행하고 표시된 로컬 URL을 엽니다. 개발 브라우저에서 테스트 계정을 생성할 수 있습니다. Auth 9099, Firestore 8081, Storage 9199, Functions 5001을 사용합니다. 프로젝트 ID는 프로그램의 로컬 연결 검사와 맞추기 위해 운영과 같은 문자열을 사용하지만, 예제의 웹 설정은 loopback과 Emulator 전용입니다. 운영 자격 증명 없이 로컬에서 개발·검증할 수 있습니다.

기본 검사는 `npm run lint`, `npm run build`, `git diff --check`, `node --test scripts/test-firebase-environment.mjs scripts/test-functions-production.mjs`입니다. 실행 중인 Emulator로 `node scripts/test-server-emulators.mjs`의 브라우저 검사를 실행하려면 Playwright와 Chrome 또는 Edge가 필요합니다. 별도 경로의 Playwright는 `PLAYWRIGHT_MODULE_PATH`로 지정할 수 있습니다.

## 설정과 Console 권한

- 개발자는 `.env.example`의 Emulator 예제를 사용합니다. `.env.local`과 사용자 데이터는 각자 로컬에 보관합니다.
- 실제 웹 클라이언트 설정은 Firebase Console의 프로젝트 설정에서 확인합니다. 운영 설정에는 Web 앱의 API 키, 인증 도메인, 프로젝트 ID, 앱 ID, 메시징 발신자 ID, 버킷과 Functions URL 및 앱 오리진이 필요합니다. 웹 설정은 브라우저에 노출되며 Admin 권한을 부여하지 않습니다.
- 실제 서비스 운영 권한이 있는 팀원만 Console의 Auth 제공업체, Firestore 규칙·인덱스, Storage 버킷·규칙, Functions 리비전과 런타임 계정을 확인하거나 변경합니다. 운영 Functions는 관리형 런타임 자격 증명을 사용합니다. 환경 변수 이름은 `functions/.env.example`을 참고합니다. 서비스 계정 JSON, 개인 키, 인증 토큰과 서버 비밀 값은 `VITE_*`나 Git에 저장하지 않습니다.
- 팀 브랜치 작업과 Emulator 테스트에는 운영 Console 권한이나 운영 배포가 필요하지 않습니다.

## 범위

포함 범위는 로그인, 작품 메타데이터와 레이어 PNG 저장·복원, IndexedDB 및 오프라인 작업 보존, 기존 자동 동기화·편집권 제어·영수증 복구와 안전한 목록 이동입니다. 운영에 배포된 1차 로그아웃 관측 코드는 DB 연동과 별개라 이 브랜치에서 제외했습니다. 로그아웃 활성화와 기존 탭 전환 검증, 추가 재시도 정책, 미배포 삭제 개선, `acquireEditSession`의 신규 `attempt` 요청은 이 브랜치 범위 밖입니다.
