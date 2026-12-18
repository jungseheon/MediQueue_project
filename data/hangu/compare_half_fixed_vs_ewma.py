import os
import numpy as np
import pandas as pd

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CANDIDATE_PATHS = [
    os.path.join(BASE_DIR, "Data.csv"),
    os.path.join(BASE_DIR, "data", "hangu", "Data.csv"),
]
csv_path = next((p for p in CANDIDATE_PATHS if os.path.exists(p)), None)
if csv_path is None:
  raise FileNotFoundError("Data.csv 파일을 찾을 수 없습니다.")

df = pd.read_csv(csv_path)
df["ServTime_min"] = df["ServTime"] / 60.0

# 1. 데이터를 중간(50%) 기준으로 앞/뒤 분할
split_idx = int(len(df) * 0.5)
train_df = df.iloc[:split_idx].copy()
test_df = df.iloc[split_idx:].copy()

# 2. 앞 절반(학습 구간)에서만 고정 평균 산출
fixed_mean = float(train_df["ServTime_min"].mean())
test_actuals = test_df["ServTime_min"].values

# 3. 뒷 절반(평가 구간) 고정 평균 MAE
fixed_errors = np.abs(test_actuals - fixed_mean)
fixed_mae = float(np.mean(fixed_errors))


# 4. 뒷 절반(평가 구간) EWMA MAE (초기값은 fixed_mean으로 동일 출발)
def run_ewma_mae(actuals, init_value, alpha):
  ewma = float(init_value)
  errors = []
  for actual in actuals:
    errors.append(abs(float(actual) - ewma))
    ewma = alpha * float(actual) + (1.0 - alpha) * ewma
  return float(np.mean(errors))


ewma_01_mae = run_ewma_mae(test_actuals, fixed_mean, 0.10)
ewma_03_mae = run_ewma_mae(test_actuals, fixed_mean, 0.30)

print(f"전체 데이터 수: {len(df)}건 (앞 50%: {len(train_df)}건 / 뒤 50%: {len(test_df)}건)")
print(f"앞 절반 고정 평균 (fixed_mean): {fixed_mean:.4f}분")
print("-" * 50)
print(f"뒤 절반 고정 평균 MAE ({fixed_mean:.2f}분 고정): {fixed_mae:.4f}분")
print(f"뒤 절반 EWMA MAE (alpha=0.10, 초기 {fixed_mean:.2f}분): {ewma_01_mae:.4f}분")
print(f"뒤 절반 EWMA MAE (alpha=0.30, 초기 {fixed_mean:.2f}분): {ewma_03_mae:.4f}분")