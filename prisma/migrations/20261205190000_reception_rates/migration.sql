-- CreateEnum
CREATE TYPE "WaitlistStatus" AS ENUM ('WAITING', 'OFFERED', 'BOOKED', 'EXPIRED', 'CANCELLED');

-- AlterEnum
ALTER TYPE "ReservationEventType" ADD VALUE 'WAITLIST_OFFERED';

-- AlterEnum
ALTER TYPE "ReservationChargeType" ADD VALUE 'CANCELLATION';

-- AlterTable
ALTER TABLE "reservations" ADD COLUMN     "cancellationPolicy" JSONB,
ADD COLUMN     "packageId" TEXT,
ADD COLUMN     "pricing" JSONB,
ADD COLUMN     "rateId" TEXT;

-- CreateTable
CREATE TABLE "cancellation_policies" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "freeCancellationHours" INTEGER,
    "refundPercent" INTEGER NOT NULL DEFAULT 100,
    "penaltyNights" INTEGER NOT NULL DEFAULT 1,
    "noShowNights" INTEGER NOT NULL DEFAULT 1,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cancellation_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rates" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "roomTypeId" TEXT NOT NULL,
    "currency" "Currency" NOT NULL,
    "nightlyRate" DECIMAL(10,2) NOT NULL,
    "weekendRate" DECIMAL(10,2),
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "minNights" INTEGER NOT NULL DEFAULT 1,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "cancellationPolicyId" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "packages" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "includes" TEXT,
    "roomTypeId" TEXT NOT NULL,
    "currency" "Currency" NOT NULL,
    "price" DECIMAL(10,2) NOT NULL,
    "nights" INTEGER NOT NULL,
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "cancellationPolicyId" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "packages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "room_type_quotas" (
    "id" TEXT NOT NULL,
    "roomTypeId" TEXT NOT NULL,
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "maxRooms" INTEGER NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "room_type_quotas_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "waitlist_entries" (
    "id" TEXT NOT NULL,
    "roomTypeId" TEXT NOT NULL,
    "arrivalDate" DATE NOT NULL,
    "departureDate" DATE NOT NULL,
    "guestName" TEXT NOT NULL,
    "guestPhone" TEXT,
    "guestEmail" TEXT,
    "adults" INTEGER NOT NULL DEFAULT 1,
    "children" INTEGER NOT NULL DEFAULT 0,
    "notes" TEXT,
    "status" "WaitlistStatus" NOT NULL DEFAULT 'WAITING',
    "reservationId" TEXT,
    "offerExpiresAt" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "waitlist_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reception_settings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "occupancyAlertPercent" INTEGER NOT NULL DEFAULT 90,
    "waitlistHoldMinutes" INTEGER NOT NULL DEFAULT 10,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "reception_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cancellation_policies_name_key" ON "cancellation_policies"("name");

-- CreateIndex
CREATE INDEX "rates_roomTypeId_startDate_endDate_idx" ON "rates"("roomTypeId", "startDate", "endDate");

-- CreateIndex
CREATE INDEX "packages_roomTypeId_startDate_endDate_idx" ON "packages"("roomTypeId", "startDate", "endDate");

-- CreateIndex
CREATE INDEX "room_type_quotas_roomTypeId_startDate_endDate_idx" ON "room_type_quotas"("roomTypeId", "startDate", "endDate");

-- CreateIndex
CREATE UNIQUE INDEX "waitlist_entries_reservationId_key" ON "waitlist_entries"("reservationId");

-- CreateIndex
CREATE INDEX "waitlist_entries_roomTypeId_status_createdAt_idx" ON "waitlist_entries"("roomTypeId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "reservations_rateId_idx" ON "reservations"("rateId");

-- CreateIndex
CREATE INDEX "reservations_packageId_idx" ON "reservations"("packageId");

-- AddForeignKey
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_rateId_fkey" FOREIGN KEY ("rateId") REFERENCES "rates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_packageId_fkey" FOREIGN KEY ("packageId") REFERENCES "packages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rates" ADD CONSTRAINT "rates_roomTypeId_fkey" FOREIGN KEY ("roomTypeId") REFERENCES "hotel_room_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rates" ADD CONSTRAINT "rates_cancellationPolicyId_fkey" FOREIGN KEY ("cancellationPolicyId") REFERENCES "cancellation_policies"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "packages" ADD CONSTRAINT "packages_roomTypeId_fkey" FOREIGN KEY ("roomTypeId") REFERENCES "hotel_room_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "packages" ADD CONSTRAINT "packages_cancellationPolicyId_fkey" FOREIGN KEY ("cancellationPolicyId") REFERENCES "cancellation_policies"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "room_type_quotas" ADD CONSTRAINT "room_type_quotas_roomTypeId_fkey" FOREIGN KEY ("roomTypeId") REFERENCES "hotel_room_types"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_roomTypeId_fkey" FOREIGN KEY ("roomTypeId") REFERENCES "hotel_room_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Fila única de ajustes de recepción (no se siembra ninguna política de cancelación).
INSERT INTO "reception_settings" ("id", "occupancyAlertPercent", "waitlistHoldMinutes", "updatedAt")
VALUES ('default', 90, 10, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;
