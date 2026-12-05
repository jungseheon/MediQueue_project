# Hangu 외래 클리닉 진료시간 데이터 (실데이터)

- 파일: `Data.csv` (원본 저장소의 `Data.csv`를 수정 없이 복사)
- 내용: 중국 광저우 Hangu 클리닉(한방·종양 외래) 의사 1명의 2018~2019년 진료 6,637건, 반일 세션 381개
- 주요 열: `Session`(진료 세션, 시간순), `Visit.No`(같은 질환 방문 횟수, 1 = 첫 방문), `StartTime`(진료 시작), `PayTime`(수납), `ServTime`(진료시간, 초)
- 한계: 도착·예약 시각과 노쇼 기록은 없음. `ServTime`은 원 논문이 (다음 환자 시작 − 시작)과 (수납 − 시작) 중 작은 값으로 추정한 값
- 출처
  - Feng, H., Jia, Y., Zhou, S., Chen, H., Huang, T. (2023). A Dataset of Service Time and Related Patient Characteristics from an Outpatient Clinic. *Data*, 8(3), 47. https://doi.org/10.3390/data8030047
  - 데이터: https://doi.org/10.5281/zenodo.7484205 , https://github.com/fenghaolin/HanguData (branch `grant`)
- 라이선스: CC BY-NC-SA 4.0 (https://creativecommons.org/licenses/by-nc-sa/4.0/). 이 폴더의 데이터에만 적용되며, 비영리 학습 목적으로만 사용

## dump.sql에 들어간 방식 (scripts/realDataDump.ts)
- 의사 31번 1명, 최근 10개 세션의 진료 189건을 진료 완료 기록으로 넣음 (환자 36~198번)
- 원본 그대로: 진료 순서, 요일, 오전/오후, 진료 시작 시각, 진료시간, 환자 ID
- 만든 값: 날짜(원본에 월·요일만 있어 2026년 11월의 같은 요일로 옮김), 예약 시각(진료 시작을 10분 단위로 내림). 도착 시각은 비움
- 초진/재진은 서비스 규칙대로 "이 의사에게 처음 완료한 진료"로 정해진다. 넣은 기록이 일부뿐이라 원본에서 재방문인 환자도 처음 나오면 초진으로 잡힌다 (189건 중 초진 163건)
