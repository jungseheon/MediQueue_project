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

INITIAL_EWMA = 10.0
alphas = np.round(np.arange(0.05, 0.95, 0.05), 2)

# 참고용: 전체 데이터(6,637건) 고정 평균 MAE
overall_mean = float(df["ServTime_min"].mean())
overall_fixed_mae = float(np.mean(np.abs(df["ServTime_min"].values - overall_mean)))

# 70:30 세션 분할 (기존 검증 코드와 동일)
sessions = sorted(df["Session"].unique())
split_idx = int(len(sessions) * 0.7)
train_sessions = sessions[:split_idx]
test_sessions = sessions[split_idx:]

# 학습 구간(앞 70% 세션)에서만 고정 평균 산출 (데이터 누수 방지)
train_fixed_mean = float(
    df[df["Session"].isin(train_sessions)]["ServTime_min"].mean()
)


def evaluate_fixed(session_ids, fixed_val):
  errors = []
  for sid in session_ids:
    vals = df[df["Session"] == sid]["ServTime_min"].values
    errors.extend(np.abs(vals - fixed_val))
  return float(np.mean(errors))


def evaluate_alpha(session_ids, alpha, init_val=INITIAL_EWMA):
  errors = []
  for sid in session_ids:
    vals = df[df["Session"] == sid]["ServTime_min"].values
    ewma = init_val
    for actual in vals:
      errors.append(abs(actual - ewma))
      ewma = alpha * actual + (1.0 - alpha) * ewma
  return float(np.mean(errors))


train_results = {a: evaluate_alpha(train_sessions, a) for a in alphas}
selected_alpha = min(train_results, key=train_results.get)

print("=" * 60)
print("[참고] 전체 데이터(6,637건) 고정 평균 기준")
print("=" * 60)
print(f"전체 평균 진료시간: {overall_mean:.4f}분 | 전체 고정 평균 MAE: {overall_fixed_mae:.4f}분")

print("\n" + "=" * 60)
print("[70:30 세션 분할] 고정 평균 vs EWMA 비교")
print("=" * 60)
print(f"학습 세션(266개) 고정 평균: {train_fixed_mean:.4f}분")
print(f"학습 구간 고정 평균({train_fixed_mean:.2f}분) MAE: {evaluate_fixed(train_sessions, train_fixed_mean):.4f}분")
print(f"학습 구간 최적 alpha: {selected_alpha:.2f} (MAE={train_results[selected_alpha]:.4f}분)")

print("\n--- 검증 구간(뒤 30%, 115개 세션) MAE 비교 ---")
print(f"고정 평균({train_fixed_mean:.2f}분) / 검증 MAE={evaluate_fixed(test_sessions, train_fixed_mean):.4f}분")
for a in [0.10, 0.30, selected_alpha]:
  print(f"EWMA alpha={a:.2f} / 검증 MAE={evaluate_alpha(test_sessions, a):.4f}분")