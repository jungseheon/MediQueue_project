import os
import numpy as np
import pandas as pd

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# 대상 CSV 경로 (HospitalOPD\Data.csv 우선, 없으면 상위/현재 폴더 탐색)
CANDIDATE_PATHS = [
    os.path.join(BASE_DIR, "data", "HospitalOPD", "Data.csv"),
    os.path.join(BASE_DIR, "Data.csv"),
    os.path.join(os.path.dirname(BASE_DIR), "Data.csv"),
]
csv_path = next((p for p in CANDIDATE_PATHS if os.path.exists(p)), None)
if csv_path is None:
  raise FileNotFoundError("Data.csv 파일을 찾을 수 없습니다.")

df = pd.read_csv(csv_path)
df["ServTime_min"] = df["ServTime"] / 60.0
actuals = df["ServTime_min"].values

# 1. 전체 평균 및 테스트할 임의 고정값 목록 설정
overall_mean = float(np.mean(actuals))
custom_fixed_list = [8.0, 10.0, 12.0, 15.0]
INITIAL_EWMA = 10.0


def fixed_mae(vals, fixed_val):
  return float(np.mean(np.abs(vals - float(fixed_val))))


def session_ewma_mae(dataframe, alpha, init_val=INITIAL_EWMA):
  errs = []
  for _, grp in dataframe.groupby("Session"):
    ewma = float(init_val)
    for actual in grp["ServTime_min"].values:
      errs.append(abs(float(actual) - ewma))
      ewma = alpha * float(actual) + (1.0 - alpha) * ewma
  return float(np.mean(errs))


print("=" * 60)
print(f"대상 파일: {csv_path} (총 {len(actuals):,}건)")
print(f"전체 평균 진료시간: {overall_mean:.4f}분")
print("=" * 60)

# 2. 전체 평균 고정값 MAE
print(f"전체 평균 고정 ({overall_mean:.2f}분) MAE : {fixed_mae(actuals, overall_mean):.4f}분")

# 3. 임의 고정값별 MAE
for val in custom_fixed_list:
  print(f"임의 고정값    ({val:5.2f}분) MAE : {fixed_mae(actuals, val):.4f}분")

# 4. 세션 기준 EWMA MAE (비교용)
print("-" * 60)
print(f"EWMA (alpha=0.10, 초기 {INITIAL_EWMA}분) MAE : {session_ewma_mae(df, 0.10, INITIAL_EWMA):.4f}분")
print(f"EWMA (alpha=0.30, 초기 {INITIAL_EWMA}분) MAE : {session_ewma_mae(df, 0.30, INITIAL_EWMA):.4f}분")