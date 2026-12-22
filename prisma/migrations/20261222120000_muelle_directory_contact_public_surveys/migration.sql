-- Muelle: datos de contacto del directorio, resultados de encuestas visibles y "A mí también me pasa".
-- Solo aditiva, escrita a mano (sin shadow DB).

-- Directorio: extensión y correo del hotel. El celular personal y el correo del expediente no se publican.
ALTER TABLE "users"
  ADD COLUMN "phoneExtension" VARCHAR(10),
  ADD COLUMN "workEmail" VARCHAR(120),
  ADD COLUMN "contactUpdatedAt" TIMESTAMP(3);

-- Las encuestas que ya existían se contestaron sabiendo que solo Dirección vería los resultados: se quedan así.
ALTER TABLE "muelle_surveys" ADD COLUMN "publicResults" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "muelle_feedback_supports" (
  "feedbackId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "muelle_feedback_supports_pkey" PRIMARY KEY ("feedbackId", "userId")
);
CREATE INDEX "muelle_feedback_supports_userId_idx" ON "muelle_feedback_supports"("userId");
ALTER TABLE "muelle_feedback_supports"
  ADD CONSTRAINT "muelle_feedback_supports_feedbackId_fkey" FOREIGN KEY ("feedbackId") REFERENCES "muelle_feedback"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "muelle_feedback_supports_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
