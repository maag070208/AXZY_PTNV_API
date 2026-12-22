-- Buzón de Muelle: mensajes que solo lee Recursos Humanos. Aditiva, escrita a mano (sin shadow DB).
ALTER TABLE "muelle_feedback" ADD COLUMN "hrOnly" BOOLEAN NOT NULL DEFAULT false;
-- Un mensaje para RH nunca puede quedar publicado.
ALTER TABLE "muelle_feedback" ADD CONSTRAINT "muelle_feedback_hr_only_not_public" CHECK (NOT ("hrOnly" AND "isPublic"));
