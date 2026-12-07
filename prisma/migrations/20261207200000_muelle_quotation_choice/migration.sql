-- Muelle: opción elegida de una cotización (como en el zip, se elige y luego
-- se hace la orden). Solo aditiva: las cotizaciones existentes quedan sin elección.
ALTER TABLE "muelle_quotations" ADD COLUMN "chosenOptionId" TEXT;
