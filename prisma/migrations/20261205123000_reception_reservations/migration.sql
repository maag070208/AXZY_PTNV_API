-- Recepción — reservas (módulo `reception`).
--
-- Migración SOLO aditiva: crea el enum de estado/canal y la tabla `reservations`
-- con sus índices y llaves foráneas hacia las habitaciones del hotel. No toca
-- tablas existentes (el drift de índices/FKs de hotel que arrastraba el historial
-- de migraciones quedó fuera a propósito: lo generado por `migrate diff` incluía
-- drops de objetos ajenos al módulo).

-- CreateEnum
CREATE TYPE "ReservationStatus" AS ENUM ('PENDING', 'CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT', 'CANCELLED', 'NO_SHOW');

-- CreateEnum
CREATE TYPE "ReservationChannel" AS ENUM ('DIRECT', 'WEB', 'PHONE', 'OTA', 'WALK_IN');

-- CreateTable
CREATE TABLE "reservations" (
    "id" TEXT NOT NULL,
    "folio" TEXT NOT NULL,
    "status" "ReservationStatus" NOT NULL DEFAULT 'CONFIRMED',
    "guestName" TEXT NOT NULL,
    "guestEmail" TEXT,
    "guestPhone" TEXT,
    "guestDocument" TEXT,
    "adults" INTEGER NOT NULL DEFAULT 1,
    "children" INTEGER NOT NULL DEFAULT 0,
    "arrivalDate" DATE NOT NULL,
    "departureDate" DATE NOT NULL,
    "roomTypeId" TEXT,
    "roomId" TEXT,
    "nightlyRate" DECIMAL(10,2) NOT NULL,
    "totalAmount" DECIMAL(10,2) NOT NULL,
    "channel" "ReservationChannel",
    "notes" TEXT,
    "createdById" TEXT,
    "checkedInAt" TIMESTAMP(3),
    "checkedOutAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "reservations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "reservations_folio_key" ON "reservations"("folio");

-- CreateIndex
CREATE INDEX "reservations_status_arrivalDate_idx" ON "reservations"("status", "arrivalDate");

-- CreateIndex
CREATE INDEX "reservations_arrivalDate_idx" ON "reservations"("arrivalDate");

-- CreateIndex
CREATE INDEX "reservations_departureDate_idx" ON "reservations"("departureDate");

-- CreateIndex
CREATE INDEX "reservations_roomId_arrivalDate_idx" ON "reservations"("roomId", "arrivalDate");

-- CreateIndex
CREATE INDEX "reservations_roomTypeId_idx" ON "reservations"("roomTypeId");

-- AddForeignKey
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_roomTypeId_fkey" FOREIGN KEY ("roomTypeId") REFERENCES "hotel_room_types"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "hotel_rooms"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
