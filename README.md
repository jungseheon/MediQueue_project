# MediQueue

실시간 예상 대기 시간 안내 기반 병원 예약 관리 시스템

> 숭실대 오픈소스기반기초설계 7조
> 정세헌(jungseheon) · 임지수(jisuyim) · 양윤서(yunseo4002) · 김태연(taetaeris)

## 주요 기능

- EWMA(지수 가중 이동 평균)로 의사별 진료 소요 시간을 보정한 예상 대기 시간 (초진·재진 구분, 설정한 최근 N건 진료로 계산)
- 실제 진료 진행 상태와 환자별 지연을 반영한 대기 시간 재계산
- 예약·체크인·호출·부재·복귀 대기열 관리
- 체크인은 예약 30분 전부터 가능 (일찍 온 환자가 앞 순번을 받아 정시 환자의 대기가 늘어나는 것을 막음)
- 부재 환자는 순서만 유지하고 뒤 환자의 예상 시각을 밀지 않음
- 지난날 대기·부재·진료 중으로 남은 대기표는 서버가 자동 정리 (EWMA 계산에서 제외)
- 의사별 알고리즘 설정(초진·재진 기본시간, 준비시간, EWMA 비율, 반영 진료 수, 지연 알림 기준·재알림 간격, 순서 임박 인원)
- 지연 알림 단계와 순서 임박 알림을 서버에서 계산해 환자 화면에 표시
- SSE로 대기열 변경 실시간 전송
- 환자용 화면: 의사 목록 기반 병원 검색·예약·변경·취소, 본인 대기 순번·예상 진료 시각·호출 안내 (30초마다 자동 갱신)

## 기술 스택

| 구분 | 사용 기술 |
| --- | --- |
| 백엔드 | Node.js, TypeScript, Express 5 |
| 데이터베이스 | PostgreSQL 17 (Docker), Prisma 7 (`@prisma/adapter-pg`) |
| 프론트엔드 | 빌드 없는 HTML·CSS·JavaScript (환자용 시연 화면, 병원용 화면) |
| 개발·테스트 | tsx, tsc, Vitest, supertest |

## 폴더 구조

~~~
src/            API 서버 (routes, services, utils, errors)
prisma/         스키마와 migration
tests/          백엔드 단위·통합 테스트 (Vitest)
frontend/       환자용 화면 (frontend/README.md 참고)
frontend/hospital/  병원용 화면: 대기열 대시보드, 예약 관리, 예측 알고리즘 설정 (frontend/hospital/README.md 참고)
docs/           API 명세(api.md), 테이블 정의(entities.md), 실데이터 예측 성능 평가(realDataEvaluation.md)
dump.sql        개발용 샘플 데이터 (데이터 전용)
scripts/        시연 데이터 생성(demoSeed), 정확도 시뮬레이션(simulateAccuracy), 실데이터 평가(realDataReplay), 실데이터 dump 생성(realDataDump)
data/hangu/     공개 실제 외래 진료 데이터와 출처·라이선스(SOURCE.md)
~~~

## 실행 방법

### 1. 환경 변수 설정

~~~sh
cp .env.example .env   # 이후 .env의 비밀번호(USER_PASSWORD)를 바꾼다
~~~

`.env`에는 비밀번호가 들어 있으므로 Git에 커밋하지 않는다.

### 2. 의존성 설치 및 데이터베이스 준비

~~~sh
npm install
npx prisma generate     # Prisma Client 생성 (설치 후·스키마 변경 후)
docker compose up -d db
npm run db:migrate
docker exec -i mediqueue-db sh -c 'psql -U $POSTGRES_USER -d $POSTGRES_DB' < dump.sql   # 선택: 샘플 데이터
~~~

`dump.sql`은 스키마 없이 데이터만 담고 있으므로 migration을 적용한 빈 DB에 한 번만 복원한다.

`dump.sql`의 31번 의사(실데이터 의사, 한방 외래)와 환자 36~198번은 공개된 실제 외래 진료 기록에서 가져온 진료 완료 189건이다. 출처·라이선스와 바꾼 값은 `data/hangu/SOURCE.md`, 다시 만드는 방법은 `scripts/realDataDump.ts`에 있다. 31번 의사의 예측 진료시간(EWMA)은 이 기록으로 계산된 값이다.

`dump.sql`의 예약은 10월 데이터라 오늘 대기열이 비어 있다. 시연 전에는 아래 명령으로 오늘(한국 시간) 기준 데이터를 만든다.

~~~sh
npm run db:demo
~~~

- 13번 의사(환자용 화면의 온유 정신건강의학과): 진료 완료 3명(초진 EWMA 반영), 진료 중 1명, 대기 3명, 아직 오지 않은 오늘 예약 2명
- 4번 환자(환자용 화면의 양윤서): 위 대기열의 2번째 대기자, 내일 14:00 23번 의사 예약
- 기존 데이터는 지우지 않으며, 13번 의사에게 오늘 예약이 이미 있으면 아무것도 만들지 않는다. 다시 만들려면 아래 "스키마 변경"의 DB 재생성 절차로 DB를 비운 뒤 `dump.sql`부터 다시 복원한다.
- 예약 시각이 어제로 넘어가지 않도록 한국 시간 새벽 2시 전에는 실행되지 않는다.

### 3. 서버 실행

~~~sh
npm run dev           # API 서버 http://localhost:3000
# 환자 화면 http://localhost:3000/
# 병원 화면 http://localhost:3000/hospital/dashboard.html
curl http://localhost:3000/health   # DB 연결 확인
~~~

환자·병원 화면과 API는 같은 서버에서 제공한다. 기존 `npm run dev:patient` 주소(5173)는 환자 화면으로 연결된다. 로컬 시연 모드는 루프백 주소에서만 실행된다.

### 운영 실행

단일 의료기관을 기준으로, 로그인과 세션 만료는 기관의 인증 프록시가 담당한다. 프록시에서 HTTPS를 종료하고 화면과 `/api`를 같은 호스트로 전달한다. 외부 요청에 포함된 모든 `X-MediQueue-*` 헤더는 제거하고, 인증에 성공한 요청에 다음 헤더를 새로 설정한다.

| 프록시가 설정할 헤더 | 값 |
| --- | --- |
| `X-MediQueue-Secret` | API와 프록시만 공유하는 `AUTH_PROXY_SECRET` 값 |
| `X-MediQueue-Role` | 기관 직원은 `staff`, 환자는 `patient` |
| `X-MediQueue-Patient` | 환자 세션에 연결된 `patients.id`. 직원 요청에서는 생략 |

`AUTH_PROXY_SECRET`에 최소 32바이트의 난수를 설정하고 `NODE_ENV=production`으로 실행한다. `CLINIC_NAME`과 `CLINIC_AREA`는 환자에게 표시할 기관명과 지역이다. 환자에게 개방할 매일의 한국 시간 예약 시각은 `CLINIC_BOOKING_TIMES`에 쉼표로 구분해 설정한다. 기본값은 13:30부터 15:30까지 30분 간격이다. 기본 바인딩은 `127.0.0.1`이다. 별도 컨테이너를 사용할 때는 `HOST`를 설정하고 API 포트에 인증 프록시만 접근하도록 네트워크를 구성한다. 브라우저는 쓰기 요청에 `X-Requested-With: MediQueue`를 보낸다. 프록시는 이 헤더를 그대로 전달한다.

~~~sh
npm ci
npx prisma generate
npm run db:migrate
npm run build
npm start
~~~

현재 SSE 구독은 서버 프로세스별로 유지되므로 실시간 운영은 API 프로세스 한 개를 기준으로 한다. 프록시에서 SSE 응답 버퍼링을 끄고 스트림의 최대 연결 시간을 로그인 세션 정책에 맞춘다.

`CLINIC_CALENDAR`는 선택 설정이다. 예를 들어 `{"clinic:Sun":[],"clinic:2026-12-25":[],"13:Mon":["13:30","14:00"]}`은 일요일과 지정 날짜에 휴진하고 의사 13번의 월요일 예약을 두 시각으로 제한한다. 시각·날짜는 한국 시간이다. 같은 범위에서는 날짜가 요일보다 우선하고, 기관과 의사 규칙이 모두 있으면 공통 시각만 개방한다. 예외 일정은 직원 등록에도 적용한다. 설정 변경 후 API를 재시작한다. 실제 병원의 휴일은 자동 입력되지 않는다.

노쇼 재예약 기능은 `20261210000000_preserve_rebooking` 마이그레이션과 새 Prisma Client가 필요하다. 배포 시 기존 절차대로 마이그레이션 후 새 서버를 시작한다. 자정을 넘긴 미종료 진료는 대시보드에서 확인해 완료할 때까지 다음 진료 시작을 막는다.

### 4. 테스트

~~~sh
npm test               # 백엔드 단위·통합 테스트 (DB 컨테이너 필요, 실행마다 고유한 임시 DB를 만들고 지움)
npm run test:unit      # DB 없이 백엔드 단위 테스트
npm run test:patient   # 환자용 화면 테스트
~~~

브라우저 검사는 실행마다 별도 PostgreSQL DB를 만들고 Chromium과 WebKit에서 같은 시나리오를 실행한다. 사용자별 브라우저 세션에 테스트용 인증 헤더를 설정한다. 환자·의사와 예약 시각은 HL7의 공개 예제에서 가져오며, 서버와 브라우저의 시계를 예약 5분 전으로 맞춘다. [HL7 FHIR R4 예약 예제](https://hl7.org/fhir/R4/appointment-example.json.html)

~~~sh
npx playwright install --only-shell chromium webkit
npm run test:browser
~~~

### 5. 예측 정확도 시뮬레이션

DB 없이 실제 예측 모듈(`src/services/calculator.ts`)로 가상의 진료일을 돌려, 단순 평균(앞 사람 수 × 10분)·고정 진료시간·EWMA 방식의 예상 시작 시각 오차를 비교한다. 데이터 모델과 가정은 `scripts/simulateAccuracy.ts` 상단 주석에 있다.

~~~sh
npm run sim:accuracy                          # 기본: 시드 7, 의사 3명 × 60일, α=0.3
npm run sim:accuracy -- --seed 1 --days 30    # 시드·기간 변경
~~~

### 6. 실제 진료 데이터로 예측 성능 평가

공개된 실제 외래 진료 기록 6,637건(Feng et al. 2023, CC BY-NC-SA 4.0, `data/hangu/SOURCE.md`)을 진료 순서대로 재생하며, 서비스와 같은 예측 모듈로 대기 환자의 시작 시각을 예측해 실제 시각과 비교한다. 고정 슬롯·누적 평균·직전 값 같은 기준선과 비교한 결과는 [실데이터 평가 결과](docs/realDataEvaluation.md)에 있다.

~~~sh
npm run eval:realdata
~~~

데이터는 비영리 학습 목적으로만 사용한다.

## 스키마 변경

스키마는 `prisma/migrations`의 migration으로만 만든다(`prisma db push`는 사용하지 않는다).

1. `prisma/schema.prisma` 수정
2. `npm run db:migrate:dev -- --name 변경내용`으로 migration 생성
3. 생성된 migration 폴더를 함께 커밋하고, [테이블 정의](docs/entities.md)도 고친다

`npx prisma migrate status`가 "Database schema is up to date!"를 출력하면 DB가 최신이다.

로컬 DB의 migration 이력이 맞지 않으면 DB를 다시 만든다. **기존 데이터는 모두 지워진다.**

~~~sh
docker exec mediqueue-db sh -c 'psql -U $POSTGRES_USER -d $POSTGRES_DB -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"'
npm run db:migrate
docker exec -i mediqueue-db sh -c 'psql -U $POSTGRES_USER -d $POSTGRES_DB' < dump.sql
~~~

## API

요청·응답과 동작의 기준 문서는 [API 명세](docs/api.md)다.

| Method | Path | 설명 |
| --- | --- | --- |
| GET | `/health` | 서버 및 DB 연결 상태 확인 |
| GET | `/api/appointments` | 예약 목록 조회 (`doctorId`, `patientId`, `status` 필터) |
| GET | `/api/appointments/:id` | 예약 상세 조회 |
| POST | `/api/appointments` | 예약 생성 |
| PATCH | `/api/appointments/:id` | 예약 일시·의사·환자·상태 수정 |
| DELETE | `/api/appointments/:id` | 예약 취소 (`cancelled`로 변경) |
| POST | `/api/appointments/:id/check-in` | 체크인, 대기 순번 발급 |
| GET | `/api/appointments/:id/wait` | 환자 본인의 대기 순번·예상 대기시간 (다른 환자 정보 제외) |
| GET | `/api/doctors/:doctorId/queue` | 의사별 대기열과 예상 시작·대기·지연 시간 |
| GET | `/api/doctors/:doctorId/stream` | 의사별 대기열 변경 실시간 구독 (SSE) |
| PATCH | `/api/queue-entries/:id/status` | 대기 상태 변경, 진료 완료 시 EWMA 갱신 |
| POST | `/api/queue-entries/:id/cancel` | 도착 접수와 예약 취소 |
| POST | `/api/queue-entries/:id/call` | 환자 호출 |
| POST | `/api/queue-entries/:id/disappear` | 호출 후 부재 처리, 순번 미루기 |
| POST | `/api/queue-entries/:id/return` | 부재 환자 대기열 복귀 |
| GET | `/api/algorithm-config/:doctorId` | 의사별 알고리즘 설정 조회 |
| PUT | `/api/algorithm-config/:doctorId` | 의사별 알고리즘 설정 저장 |
| GET·POST | `/api/doctors` | 의사 목록 조회 (`department` 필터)·등록 |
| GET·PATCH·DELETE | `/api/doctors/:id` | 의사 상세 조회·수정·삭제 (예약이 있으면 삭제 불가) |
| GET | `/api/doctors/:id/service-time-stats` | 의사별 초진·재진 EWMA(현재 예상 진료시간) |
| GET·POST | `/api/patients` | 환자 목록 조회 (`name` 검색)·등록 |
| GET·PATCH·DELETE | `/api/patients/:id` | 환자 상세 조회·수정·삭제 (예약이 있으면 삭제 불가) |

## GitHub 협업 규칙

`main`에 직접 푸시하지 않고, 기능별 브랜치에서 작업한 뒤 Pull Request로 머지한다.

~~~sh
git checkout main && git pull origin main   # 1. 최신 main 받기
git checkout -b feat/기능이름               # 2. 기능 브랜치 생성 (예: feat/login)
git add . && git commit -m "feat: 구현한 기능 설명"   # 3. 커밋
git push origin feat/기능이름               # 4. 푸시
~~~

5. GitHub에서 `main`으로 Pull Request를 만들고, 본인 외 1명의 리뷰를 받은 뒤 머지한다.
