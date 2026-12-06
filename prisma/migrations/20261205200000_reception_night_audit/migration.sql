-- CreateEnum
CREATE TYPE "NightAuditStatus" AS ENUM ('CLOSED', 'REOPENED');

-- CreateTable
CREATE TABLE "night_audits" (
    "id" TEXT NOT NULL,
    "folio" TEXT NOT NULL,
    "businessDate" DATE NOT NULL,
    "status" "NightAuditStatus" NOT NULL DEFAULT 'CLOSED',
    "closedById" TEXT NOT NULL,
    "closedAt" TIMESTAMP(3) NOT NULL,
    "notes" TEXT,
    "reopenedById" TEXT,
    "reopenedAt" TIMESTAMP(3),
    "reopenReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "night_audits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "daily_metrics" (
    "id" TEXT NOT NULL,
    "businessDate" DATE NOT NULL,
    "nightAuditId" TEXT NOT NULL,
    "roomsAvailable" INTEGER NOT NULL,
    "roomsSold" INTEGER NOT NULL,
    "occupancy" DECIMAL(5,4) NOT NULL,
    "roomRevenue" DECIMAL(12,2) NOT NULL,
    "otherRevenue" DECIMAL(12,2) NOT NULL,
    "adr" DECIMAL(12,2) NOT NULL,
    "revpar" DECIMAL(12,2) NOT NULL,
    "usdRate" DECIMAL(12,6),
    "snapshot" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_metrics_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "night_audits_folio_key" ON "night_audits"("folio");

-- CreateIndex
CREATE UNIQUE INDEX "night_audits_businessDate_key" ON "night_audits"("businessDate");

-- CreateIndex
CREATE UNIQUE INDEX "daily_metrics_businessDate_key" ON "daily_metrics"("businessDate");

-- CreateIndex
CREATE UNIQUE INDEX "daily_metrics_nightAuditId_key" ON "daily_metrics"("nightAuditId");

-- AddForeignKey
ALTER TABLE "night_audits" ADD CONSTRAINT "night_audits_closedById_fkey" FOREIGN KEY ("closedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "night_audits" ADD CONSTRAINT "night_audits_reopenedById_fkey" FOREIGN KEY ("reopenedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "daily_metrics" ADD CONSTRAINT "daily_metrics_nightAuditId_fkey" FOREIGN KEY ("nightAuditId") REFERENCES "night_audits"("id") ON DELETE CASCADE ON UPDATE CASCADE;

