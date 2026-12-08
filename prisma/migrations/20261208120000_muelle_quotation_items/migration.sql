-- Muelle: cotizaciones con varios renglones (`muelle_quotation_items`).
--
-- Migración SOLO aditiva, escrita a mano (sin shadow DB). Las columnas
-- product/quantity/unit de `muelle_quotations` se conservan (copia del primer
-- renglón); los renglones son la fuente de verdad.

-- CreateTable
CREATE TABLE "muelle_quotation_items" (
    "id" TEXT NOT NULL,
    "quotationId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "product" VARCHAR(200) NOT NULL,
    "quantity" DECIMAL(12,3) NOT NULL,
    "unit" VARCHAR(30) NOT NULL,
    "notes" VARCHAR(300),

    CONSTRAINT "muelle_quotation_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "muelle_quotation_items_quotationId_idx" ON "muelle_quotation_items"("quotationId");

-- AddForeignKey
ALTER TABLE "muelle_quotation_items" ADD CONSTRAINT "muelle_quotation_items_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "muelle_quotations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: un renglón (posición 0) por cada cotización existente.
INSERT INTO "muelle_quotation_items" ("id", "quotationId", "position", "product", "quantity", "unit")
SELECT gen_random_uuid()::text, "id", 0, "product", "quantity", "unit"
FROM "muelle_quotations";
