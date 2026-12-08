-- Muelle: precio unitario por renglón en cada opción de proveedor.
-- Migración SOLO aditiva, escrita a mano (sin shadow DB).

-- CreateTable
CREATE TABLE "muelle_quotation_option_items" (
    "id" TEXT NOT NULL,
    "optionId" TEXT NOT NULL,
    "quotationItemId" TEXT NOT NULL,
    "unitPrice" DECIMAL(14,2) NOT NULL,
    "notes" VARCHAR(300),

    CONSTRAINT "muelle_quotation_option_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "muelle_quotation_option_items_optionId_quotationItemId_key" ON "muelle_quotation_option_items"("optionId", "quotationItemId");

-- CreateIndex
CREATE INDEX "muelle_quotation_option_items_quotationItemId_idx" ON "muelle_quotation_option_items"("quotationItemId");

-- AddForeignKey
ALTER TABLE "muelle_quotation_option_items" ADD CONSTRAINT "muelle_quotation_option_items_optionId_fkey" FOREIGN KEY ("optionId") REFERENCES "muelle_quotation_options"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_quotation_option_items" ADD CONSTRAINT "muelle_quotation_option_items_quotationItemId_fkey" FOREIGN KEY ("quotationItemId") REFERENCES "muelle_quotation_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
