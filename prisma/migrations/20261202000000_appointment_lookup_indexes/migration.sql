CREATE INDEX "appointments_doctor_id_scheduled_at_idx" ON "appointments" ("doctor_id", "scheduled_at");
CREATE INDEX "appointments_patient_id_scheduled_at_idx" ON "appointments" ("patient_id", "scheduled_at");
CREATE INDEX "appointments_status_scheduled_at_idx" ON "appointments" ("status", "scheduled_at");
