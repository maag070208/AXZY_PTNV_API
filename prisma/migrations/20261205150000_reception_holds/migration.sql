-- Recepción — apartados (holds) y estado EXPIRED.
--
-- Un PENDING con `holdExpiresAt` vigente bloquea su habitación; al vencer, el
-- barrido del servicio lo pasa a EXPIRED y la habitación vuelve a ofrecerse.
-- La columna es nullable: las reservas CONFIRMED no expiran.

-- AlterEnum
ALTER TYPE "ReservationStatus" ADD VALUE 'EXPIRED';

-- AlterTable
ALTER TABLE "reservations" ADD COLUMN "holdExpiresAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "reservations_status_holdExpiresAt_idx" ON "reservations"("status", "holdExpiresAt");
