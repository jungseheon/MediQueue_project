import os
import numpy as np
import pandas as pd

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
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

COLD_START_INIT = 10.0


def eval_session_running_median(dataframe, init_val=COLD_START_INIT):
  errors = []
  for _, grp in dataframe.groupby("Session"):
    history = []
    for actual in grp["ServTime_min"].values:
      actual = float(actual)
      pred = float(init_val) if len(history) == 0 else float(np.median(history))
      errors.append(abs(actual - pred))
      history.append(actual)
  return float(np.mean(errors))


def eval_session_ewma(dataframe, alpha, init_val=COLD_START_INIT):
  errors = []
  for _, grp in dataframe.groupby("Session"):
    ewma = float(init_val)
    for actual in grp["ServTime_min"].values:
      actual = float(actual)
      errors.append(abs(actual - ewma))
      ewma = alpha * actual + (1.0 - alpha) * ewma
  return float(np.mean(errors))


print(f"대상 파일: {csv_path} (총 {len(df):,}건)")
print(f"세션 누적 중앙값 MAE       : {eval_session_running_median(df, COLD_START_INIT):.4f}분")
print(f"세션 EWMA (alpha=0.10) MAE : {eval_session_ewma(df, 0.10, COLD_START_INIT):.4f}분")
print(f"세션 EWMA (alpha=0.30) MAE : {eval_session_ewma(df, 0.30, COLD_START_INIT):.4f}분")