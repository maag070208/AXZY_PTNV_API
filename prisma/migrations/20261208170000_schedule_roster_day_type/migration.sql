-- Estados del día en el rol semanal (turno, descanso, vacaciones, permiso, incapacidad, falta)
-- e INCIDENCIAS por persona y semana. Escrita a mano; aditiva con backfill.

-- AlterTable
ALTER TABLE "schedule_roster_entries" ADD COLUMN "dayType" TEXT NOT NULL DEFAULT 'SHIFT';
ALTER TABLE "schedule_roster_entries" ADD COLUMN "note" VARCHAR(300);

-- Backfill: sin horario = descanso; el resto, turno.
UPDATE "schedule_roster_entries" SET "dayType" = 'REST' WHERE "scheduleId" IS NULL;
UPDATE "schedule_roster_entries" SET "dayType" = 'SHIFT' WHERE "scheduleId" IS NOT NULL;

-- La regla "turno XOR descanso" se reemplaza por una sobre el estado del día.
ALTER TABLE "schedule_roster_entries" DROP CONSTRAINT "schedule_roster_entries_shift_xor_rest";
ALTER TABLE "schedule_roster_entries" ADD CONSTRAINT "schedule_roster_entries_day_type_check" CHECK (
    "dayType" IN ('SHIFT', 'REST', 'VACATION', 'PERMISSION', 'SICK', 'ABSENT')
    AND (("dayType" = 'SHIFT') = ("scheduleId" IS NOT NULL))
    AND ("restDay" = ("dayType" = 'REST'))
);

-- CreateTable
CREATE TABLE "schedule_roster_week_notes" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "weekStart" TIMESTAMP(3) NOT NULL,
    "text" VARCHAR(500) NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "schedule_roster_week_notes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "schedule_roster_week_notes_weekStart_idx" ON "schedule_roster_week_notes"("weekStart");

-- CreateIndex
CREATE UNIQUE INDEX "schedule_roster_week_notes_userId_weekStart_key" ON "schedule_roster_week_notes"("userId", "weekStart");

-- AddForeignKey
ALTER TABLE "schedule_roster_week_notes" ADD CONSTRAINT "schedule_roster_week_notes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
