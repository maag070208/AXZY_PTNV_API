-- Buzón de Muelle visible para todo el personal. Solo aditiva, escrita a mano (sin shadow DB).
-- Lo enviado hasta hoy se mandó como privado: se queda en false y no se publica.
ALTER TABLE "muelle_feedback" ADD COLUMN "isPublic" BOOLEAN NOT NULL DEFAULT false;
