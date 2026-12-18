from collections import defaultdict
import csv
from datetime import datetime, timedelta
import os

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
INPUT_PATH = os.path.join(BASE_DIR, "HospitalOPD-noname.csv")
OUTPUT_PATH = os.path.join(BASE_DIR, "HospitalOPD_processed.csv")


def parse_dt(s):
  if not s or not s.strip():
    return None
  s = s.strip()
  for fmt in (
      "%m/%d/%Y %H:%M",
      "%m/%d/%Y %H:%M:%S",
      "%Y-%m-%d %H:%M:%S",
      "%Y-%m-%d %H:%M",
  ):
    try:
      return datetime.strptime(s, fmt)
    except ValueError:
      continue
  return None


# 1. appointment_id 기준 1진료 1행 병합 (Admin 및 누락 행 제외)
appts = {}
with open(INPUT_PATH, mode="r", encoding="utf-8-sig", newline="") as f:
  reader = csv.DictReader(f)
  for row in reader:
    doc_name = (row.get("prescription_doctor_name") or "").strip()
    if doc_name.lower() == "admin":
      continue
    appt_dt = parse_dt(row.get("appointment_start_datetime"))
    rx_start = parse_dt(row.get("prescription_start_datetime"))
    rx_end = parse_dt(row.get("prescription_end_datetime"))
    if not appt_dt or not rx_start or not rx_end:
      continue

    aid = int(row["appointment_id"])
    pid = int(row["patient_id"])
    did = int(row["prescription_doctor_id"])

    if aid not in appts:
      appts[aid] = {
          "appointment_id": aid,
          "patient_id": pid,
          "doctor_id": did,
          "doctor_name": doc_name,
          "appt_start_utc": appt_dt,
          "rx_start_utc": rx_start,
          "rx_end_utc": rx_end,
      }
    else:
      rec = appts[aid]
      if appt_dt < rec["appt_start_utc"]:
        rec["appt_start_utc"] = appt_dt
      if rx_start < rec["rx_start_utc"]:
        rec["rx_start_utc"] = rx_start
      if rx_end > rec["rx_end_utc"]:
        rec["rx_end_utc"] = rx_end

# 2. UTC -> UTC+5 (PKT) 보정 및 시간순 정렬
pkt_offset = timedelta(hours=5)
records = []
for rec in appts.values():
  rec["appt_start"] = rec["appt_start_utc"] + pkt_offset
  rec["rx_start"] = rec["rx_start_utc"] + pkt_offset
  rec["rx_end"] = rec["rx_end_utc"] + pkt_offset
  records.append(rec)

records.sort(key=lambda r: (r["doctor_id"], r["rx_start"], r["appointment_id"]))

# 3. 날짜, 세션(Session), 방문 횟수(Visit.No) 산출
session_map = {}
visit_counts = defaultdict(int)
session_groups = defaultdict(list)

for rec in records:
  rs = rec["rx_start"]
  rec["Date"] = rs.strftime("%Y-%m-%d")
  rec["Month"] = rs.strftime("%B")
  rec["DayOfWeek"] = rs.strftime("%A")
  rec["WorkingDay"] = rec["DayOfWeek"] != "Sunday"
  rec["AM_PM"] = "morning" if rs.hour < 15 else "afternoon"

  s_key = (rec["doctor_id"], rec["Date"], rec["AM_PM"])
  if s_key not in session_map:
    session_map[s_key] = len(session_map) + 1
  rec["Session"] = session_map[s_key]

  v_key = (rec["doctor_id"], rec["patient_id"])
  visit_counts[v_key] += 1
  rec["Visit.No"] = visit_counts[v_key]

  session_groups[s_key].append(rec)

# 4. ServTime(초) 추정: min(다음 환자 시작 - 시작, 처방 종료 - 시작)
for s_key, grp in session_groups.items():
  for i, rec in enumerate(grp):
    inter_valid = None
    if i + 1 < len(grp):
      inter_sec = (grp[i + 1]["rx_start"] - rec["rx_start"]).total_seconds()
      if 60 <= inter_sec <= 3600:
        inter_valid = inter_sec

    rx_dur_sec = (rec["rx_end"] - rec["rx_start"]).total_seconds()
    rx_valid = rx_dur_sec if 60 <= rx_dur_sec <= 3600 else None

    if rx_valid is not None and inter_valid is not None:
      raw_serv = min(rx_valid, inter_valid)
    elif rx_valid is not None:
      raw_serv = rx_valid
    elif inter_valid is not None:
      raw_serv = inter_valid
    else:
      raw_serv = 480

    serv_time = int(max(180, min(2700, raw_serv)))
    rec["ServTime"] = serv_time
    rec["StartTime"] = rec["rx_start"].strftime("%H:%M:%S")
    eff_end = (
        rec["rx_end"]
        if rx_valid is not None
        else (rec["rx_start"] + timedelta(seconds=serv_time))
    )
    rec["PayTime"] = eff_end.strftime("%H:%M:%S")
    rec["ApptTime"] = rec["appt_start"].strftime("%H:%M:%S")

    wait_sec = (rec["rx_start"] - rec["appt_start"]).total_seconds()
    rec["ActualWaitSec"] = f"{wait_sec:.1f}" if 0 <= wait_sec <= 14400 else ""

fieldnames = [
    "ID",
    "DoctorID",
    "DoctorName",
    "Date",
    "Session",
    "Month",
    "DayOfWeek",
    "WorkingDay",
    "AM_PM",
    "Visit.No",
    "Gender",
    "M.Cancer",
    "S.Cancer",
    "ApptTime",
    "StartTime",
    "PayTime",
    "Address",
    "ServTime",
    "ActualWaitSec",
]

with open(OUTPUT_PATH, mode="w", encoding="utf-8-sig", newline="") as f:
  writer = csv.DictWriter(f, fieldnames=fieldnames)
  writer.writeheader()
  for rec in records:
    writer.writerow({
        "ID": f"P{rec['patient_id']}",
        "DoctorID": rec["doctor_id"],
        "DoctorName": rec["doctor_name"],
        "Date": rec["Date"],
        "Session": rec["Session"],
        "Month": rec["Month"],
        "DayOfWeek": rec["DayOfWeek"],
        "WorkingDay": rec["WorkingDay"],
        "AM_PM": rec["AM_PM"],
        "Visit.No": rec["Visit.No"],
        "Gender": "U",
        "M.Cancer": False,
        "S.Cancer": False,
        "ApptTime": rec["ApptTime"],
        "StartTime": rec["StartTime"],
        "PayTime": rec["PayTime"],
        "Address": "Unknown",
        "ServTime": rec["ServTime"],
        "ActualWaitSec": rec["ActualWaitSec"],
    })

print(f"생성 완료: {OUTPUT_PATH} (총 {len(records)}건)")