import os
import numpy as np
import pandas as pd

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# data\HospitalOPD\Data.csv 우선 탐색
CANDIDATE_PATHS = [
    os.path.join(BASE_DIR, "data", "HospitalOPD", "Data.csv"),
    os.path.join(BASE_DIR, "HospitalOPD", "Data.csv"),
    os.path.join(BASE_DIR, "Data.csv"),
]
csv_path = next((p for p in CANDIDATE_PATHS if os.path.exists(p)), None)
if csv_path is None:
  raise FileNotFoundError(
      "data/HospitalOPD/Data.csv 파일을 찾을 수 없습니다."
  )

df = pd.read_csv(csv_path)
df["ServTime_min"] = df["ServTime"] / 60.0

has_doctor = "DoctorID" in df.columns
if has_doctor:
  sort_cols = [c for c in ["DoctorID", "Date", "StartTime", "Session"] if c in df.columns]
  df = df.sort_values(sort_cols).reset_index(drop=True)
else:
  sort_cols = [c for c in ["Session", "StartTime"] if c in df.columns]
  df = df.sort_values(sort_cols).reset_index(drop=True)

INITIAL_EWMA = 10.0
alphas = np.round(np.arange(0.05, 0.95, 0.05), 2)


def eval_ewma_sessions(session_ids, alpha, init_val=INITIAL_EWMA):
  errors = []
  for sid in session_ids:
    vals = df[df["Session"] == sid]["ServTime_min"].values
    ewma = init_val
    for actual in vals:
      errors.append(abs(actual - ewma))
      ewma = alpha * actual + (1.0 - alpha) * ewma
  return float(np.mean(errors)) if errors else np.nan


def eval_fixed_sessions(session_ids, fixed_val):
  errors = []
  for sid in session_ids:
    vals = df[df["Session"] == sid]["ServTime_min"].values
    errors.extend(np.abs(vals - fixed_val))
  return float(np.mean(errors)) if errors else np.nan


print("=" * 60)
print(f"[1] 대상 파일: {csv_path}")
print("=" * 60)
print(f"총 건수 : {len(df):,}건 | 세션 수 : {df['Session'].nunique()}개")
if has_doctor:
  print(f"의사 수 : {df['DoctorID'].nunique()}명 (DoctorID 기준 세션 분할 적용)")
else:
  print("의사 수 : 단일 기준 (Session 순서 기준 분할 적용)")
print(
    f"진료시간: 평균 {df['ServTime_min'].mean():.2f}분 / 중앙값"
    f" {df['ServTime_min'].median():.2f}분 / 표준편차"
    f" {df['ServTime_min'].std():.2f}분"
)

all_sessions = sorted(df["Session"].unique())
alpha_df = pd.DataFrame([
    {"alpha": a, "MAE_min": eval_ewma_sessions(all_sessions, a)} for a in alphas
])
print("\n" + "=" * 60)
print("[2] α별 전체 MAE (0.05 ~ 0.90)")
print("=" * 60)
print(alpha_df.round(4).to_string(index=False))

# 70:30 세션 분할
train_sessions = []
test_sessions = []
if has_doctor:
  for _, grp in df.groupby("DoctorID", sort=False):
    ds = list(dict.fromkeys(grp["Session"].tolist()))
    if len(ds) < 2:
      train_sessions.extend(ds)
    else:
      cut = max(1, int(len(ds) * 0.7))
      train_sessions.extend(ds[:cut])
      test_sessions.extend(ds[cut:])
else:
  cut = int(len(all_sessions) * 0.7)
  train_sessions = all_sessions[:cut]
  test_sessions = all_sessions[cut:]

train_fixed_mean = float(
    df[df["Session"].isin(train_sessions)]["ServTime_min"].mean()
)
train_maes = {a: eval_ewma_sessions(train_sessions, a) for a in alphas}
selected_alpha = min(train_maes, key=train_maes.get)

print("\n" + "=" * 60)
print("[3] 70:30 세션 분할 검증 (고정 평균 vs EWMA)")
print("=" * 60)
print(f"학습 세션: {len(train_sessions)}개 | 검증 세션: {len(test_sessions)}개")
print(f"학습 구간 고정 평균: {train_fixed_mean:.4f}분")
print(f"학습 구간 최적 alpha: {selected_alpha:.2f} (학습 MAE={train_maes[selected_alpha]:.4f}분)")
print("\n--- 검증 구간(뒤 30%) MAE ---")
print(f"고정 평균({train_fixed_mean:.2f}분) / 검증 MAE={eval_fixed_sessions(test_sessions, train_fixed_mean):.4f}분")
for a in [0.10, 0.30, selected_alpha]:
  print(f"EWMA alpha={a:.2f} / 검증 MAE={eval_ewma_sessions(test_sessions, a):.4f}분")