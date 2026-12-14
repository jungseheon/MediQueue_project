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
df["is_first_visit"] = df["Visit.No"] == 1

COLD_START_INIT = 10.0


def eval_stream(vals, first_flags, alpha, mode="ewma", init_val=COLD_START_INIT):
  """
    mode:
      - 'fixed_14_11': 초진 14분, 재진 11분 고정
      - 'cum_mean'   : 직전까지 관측된 값의 누적 평균
      - 'ewma'       : EWMA 온라인 갱신
    """
  errors = []
  cum_sum = 0.0
  ewma = float(init_val)

  for idx, (actual, is_first) in enumerate(zip(vals, first_flags)):
    actual = float(actual)
    if mode == "fixed_14_11":
      pred = 14.0 if is_first else 11.0
    elif mode == "cum_mean":
      pred = float(init_val) if idx == 0 else (cum_sum / idx)
    elif mode == "ewma":
      pred = ewma
      ewma = alpha * actual + (1.0 - alpha) * ewma
    else:
      raise ValueError(f"알 수 없는 mode: {mode}")

    errors.append(abs(actual - pred))
    cum_sum += actual

  return float(np.mean(errors))


# 1. 전체 데이터(6,637건) 연속 기준 비교
all_vals = df["ServTime_min"].values
all_first = df["is_first_visit"].values

print("=" * 60)
print("[1] 전체 연속 시계열 기준 (6,637건) MAE 비교")
print("=" * 60)
print(f"고정 14분/11분       : {eval_stream(all_vals, all_first, 0.0, 'fixed_14_11'):.4f}분")
print(f"누적 평균            : {eval_stream(all_vals, all_first, 0.0, 'cum_mean', COLD_START_INIT):.4f}분")
print(f"EWMA (alpha=0.10)    : {eval_stream(all_vals, all_first, 0.10, 'ewma', COLD_START_INIT):.4f}분")
print(f"EWMA (alpha=0.30)    : {eval_stream(all_vals, all_first, 0.30, 'ewma', COLD_START_INIT):.4f}분")

# 2. 세션별 리셋 기준 (381개 세션) MAE 비교
sess_errs = {
    "fixed_14_11": [],
    "cum_mean": [],
    "ewma_010": [],
    "ewma_030": [],
}

for _, grp in df.groupby("Session"):
  s_vals = grp["ServTime_min"].values
  s_first = (grp["Visit.No"] == 1).values

  # 세션 단위 오차 수집
  cum_sum = 0.0
  e01, e03 = COLD_START_INIT, COLD_START_INIT
  for idx, (actual, is_first) in enumerate(zip(s_vals, s_first)):
    actual = float(actual)
    pred_fixed = 14.0 if is_first else 11.0
    pred_cum = COLD_START_INIT if idx == 0 else (cum_sum / idx)

    sess_errs["fixed_14_11"].append(abs(actual - pred_fixed))
    sess_errs["cum_mean"].append(abs(actual - pred_cum))
    sess_errs["ewma_010"].append(abs(actual - e01))
    sess_errs["ewma_030"].append(abs(actual - e03))

    cum_sum += actual
    e01 = 0.10 * actual + 0.90 * e01
    e03 = 0.30 * actual + 0.70 * e03

print("\n" + "=" * 60)
print("[2] 세션별 초기화 기준 (381개 세션) MAE 비교")
print("=" * 60)
print(f"고정 14분/11분       : {np.mean(sess_errs['fixed_14_11']):.4f}분")
print(f"누적 평균            : {np.mean(sess_errs['cum_mean']):.4f}분")
print(f"EWMA (alpha=0.10)    : {np.mean(sess_errs['ewma_010']):.4f}분")
print(f"EWMA (alpha=0.30)    : {np.mean(sess_errs['ewma_030']):.4f}분")