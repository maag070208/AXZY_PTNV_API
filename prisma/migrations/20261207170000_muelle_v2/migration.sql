-- Muelle v2: gerentes (`isManager`), manuales públicos (`isPublic`) y cotizaciones.
--
-- Migración SOLO aditiva, escrita a mano (sin shadow DB). No modifica datos
-- existentes: las banderas nuevas quedan en false y los manuales previos, privados.

-- AlterTable
ALTER TABLE "muelle_person_roles" ADD COLUMN "isManager" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "muelle_manuals" ADD COLUMN "isPublic" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "muelle_quotations" (
    "id" TEXT NOT NULL,
    "folio" TEXT NOT NULL,
    "requesterId" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "product" VARCHAR(200) NOT NULL,
    "quantity" DECIMAL(12,3) NOT NULL,
    "unit" VARCHAR(30) NOT NULL,
    "neededBy" DATE,
    "details" VARCHAR(2000),
    "suggestedSupplier" VARCHAR(120),
    "status" TEXT NOT NULL,
    "purchaseOrderId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "muelle_quotations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_quotation_options" (
    "id" TEXT NOT NULL,
    "quotationId" TEXT NOT NULL,
    "supplier" VARCHAR(120) NOT NULL,
    "totalPrice" DECIMAL(14,2) NOT NULL,
    "deliveryDays" INTEGER,
    "notes" VARCHAR(500),
    "storageKey" TEXT,
    "fileName" TEXT,
    "mimeType" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "muelle_quotation_options_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "muelle_quotations_folio_key" ON "muelle_quotations"("folio");

-- CreateIndex
CREATE UNIQUE INDEX "muelle_quotations_purchaseOrderId_key" ON "muelle_quotations"("purchaseOrderId");

-- CreateIndex
CREATE INDEX "muelle_quotations_departmentId_status_idx" ON "muelle_quotations"("departmentId", "status");

-- CreateIndex
CREATE INDEX "muelle_quotations_requesterId_idx" ON "muelle_quotations"("requesterId");

-- CreateIndex
CREATE INDEX "muelle_quotation_options_quotationId_idx" ON "muelle_quotation_options"("quotationId");

-- AddForeignKey
ALTER TABLE "muelle_quotations" ADD CONSTRAINT "muelle_quotations_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_quotations" ADD CONSTRAINT "muelle_quotations_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_quotations" ADD CONSTRAINT "muelle_quotations_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "muelle_purchase_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_quotation_options" ADD CONSTRAINT "muelle_quotation_options_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "muelle_quotations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
