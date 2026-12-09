ALTER TABLE "appointments" ADD COLUMN "rebooked_from_id" BIGINT;
CREATE UNIQUE INDEX "appointments_rebooked_from_id_key" ON "appointments"("rebooked_from_id");
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_rebooked_from_id_fkey"
  FOREIGN KEY ("rebooked_from_id") REFERENCES "appointments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
