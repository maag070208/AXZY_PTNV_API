-- CreateEnum
CREATE TYPE "ReservationEventType" AS ENUM ('CREATED', 'UPDATED', 'HELD', 'CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT', 'CANCELLED', 'EXPIRED', 'NO_SHOW', 'ROOM_MOVED', 'EARLY_CHECK_IN', 'LATE_CHECK_OUT', 'GUEST_ADDED', 'GUEST_REMOVED', 'PASS_ISSUED');

-- AlterTable
ALTER TABLE "reservations" ADD COLUMN     "earlyCheckIn" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "lateCheckOutTime" TEXT,
ADD COLUMN     "noShowAt" TIMESTAMP(3),
ADD COLUMN     "noShowReason" TEXT,
ADD COLUMN     "passCode" TEXT;

-- CreateTable
CREATE TABLE "reservation_guests" (
    "id" TEXT NOT NULL,
    "reservationId" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "document" TEXT,
    "isMinor" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reservation_guests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reservation_events" (
    "id" TEXT NOT NULL,
    "reservationId" TEXT NOT NULL,
    "type" "ReservationEventType" NOT NULL,
    "actorId" TEXT,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reservation_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "reservation_guests_reservationId_idx" ON "reservation_guests"("reservationId");

-- CreateIndex
CREATE INDEX "reservation_events_reservationId_createdAt_idx" ON "reservation_events"("reservationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "reservations_passCode_key" ON "reservations"("passCode");

-- AddForeignKey
ALTER TABLE "reservation_guests" ADD CONSTRAINT "reservation_guests_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservation_events" ADD CONSTRAINT "reservation_events_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservation_events" ADD CONSTRAINT "reservation_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Backfill de "passCode" para las reservas activas existentes: sin código, el
-- check-in exprés no las encontraría. Reintenta si el código aleatorio choca.
DO $$
DECLARE
  r RECORD;
  candidate TEXT;
BEGIN
  FOR r IN SELECT "id" FROM "reservations" WHERE "passCode" IS NULL AND "status" IN ('PENDING', 'CONFIRMED') LOOP
    LOOP
      candidate := lpad((floor(random() * 1000000))::int::text, 6, '0');
      EXIT WHEN NOT EXISTS (SELECT 1 FROM "reservations" WHERE "passCode" = candidate);
    END LOOP;
    UPDATE "reservations" SET "passCode" = candidate WHERE "id" = r."id";
  END LOOP;
END $$;
