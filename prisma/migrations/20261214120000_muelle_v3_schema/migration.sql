-- Muelle v3 (fase 1): tablas y columnas nuevas.
-- Migración SOLO aditiva, escrita a mano (sin shadow DB ni `migrate dev`).
-- Backfill: catálogo de proveedores con los nombres ya usados en órdenes y cotizaciones.

-- AlterTable
ALTER TABLE "users" ADD COLUMN "birthMonthDay" VARCHAR(5);

-- AlterTable
ALTER TABLE "muelle_person_roles" ADD COLUMN "isFeedbackReviewer" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "muelle_purchase_orders" ADD COLUMN "purchaseOrderNumber" TEXT,
ADD COLUMN "receivedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "muelle_suppliers" (
    "id" TEXT NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "category" VARCHAR(80),
    "contactName" VARCHAR(120),
    "phone" VARCHAR(40),
    "email" VARCHAR(120),
    "taxId" VARCHAR(20),
    "paymentTerms" VARCHAR(120),
    "notes" VARCHAR(500),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "muelle_suppliers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_purchase_quotes" (
    "id" TEXT NOT NULL,
    "purchaseOrderId" TEXT NOT NULL,
    "supplierId" TEXT,
    "supplierName" VARCHAR(120) NOT NULL,
    "totalPrice" DECIMAL(14,2) NOT NULL,
    "deliveryDays" INTEGER,
    "notes" VARCHAR(500),
    "chosen" BOOLEAN NOT NULL DEFAULT false,
    "storageKey" TEXT,
    "fileName" TEXT,
    "mimeType" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "muelle_purchase_quotes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_calendar_events" (
    "id" TEXT NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "type" VARCHAR(20) NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "allDay" BOOLEAN NOT NULL DEFAULT false,
    "location" VARCHAR(200),
    "departmentId" TEXT,
    "description" VARCHAR(2000),
    "authorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "muelle_calendar_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_surveys" (
    "id" TEXT NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "description" VARCHAR(1000),
    "departmentId" TEXT,
    "anonymous" BOOLEAN NOT NULL DEFAULT true,
    "closesAt" TIMESTAMP(3) NOT NULL,
    "status" VARCHAR(20) NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "muelle_surveys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_survey_questions" (
    "id" TEXT NOT NULL,
    "surveyId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "text" VARCHAR(500) NOT NULL,
    "type" VARCHAR(20) NOT NULL,
    "options" JSONB,

    CONSTRAINT "muelle_survey_questions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_survey_participants" (
    "id" TEXT NOT NULL,
    "surveyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "muelle_survey_participants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_survey_answers" (
    "id" TEXT NOT NULL,
    "surveyId" TEXT NOT NULL,
    "respondentId" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "muelle_survey_answers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_survey_answer_values" (
    "id" TEXT NOT NULL,
    "answerId" TEXT NOT NULL,
    "questionId" TEXT NOT NULL,
    "numericValue" INTEGER,
    "optionValue" VARCHAR(200),
    "textValue" VARCHAR(2000),

    CONSTRAINT "muelle_survey_answer_values_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_feedback" (
    "id" TEXT NOT NULL,
    "folio" VARCHAR(20) NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "departmentId" TEXT,
    "message" VARCHAR(2000) NOT NULL,
    "anonymous" BOOLEAN NOT NULL DEFAULT false,
    "senderId" TEXT,
    "status" VARCHAR(20) NOT NULL,
    "reply" VARCHAR(2000),
    "reviewedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "muelle_feedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "muelle_suppliers_name_key" ON "muelle_suppliers"("name");

-- CreateIndex
CREATE INDEX "muelle_purchase_quotes_purchaseOrderId_idx" ON "muelle_purchase_quotes"("purchaseOrderId");

-- CreateIndex
CREATE INDEX "muelle_calendar_events_startsAt_endsAt_idx" ON "muelle_calendar_events"("startsAt", "endsAt");

-- CreateIndex
CREATE INDEX "muelle_calendar_events_location_idx" ON "muelle_calendar_events"("location");

-- CreateIndex
CREATE INDEX "muelle_surveys_status_closesAt_idx" ON "muelle_surveys"("status", "closesAt");

-- CreateIndex
CREATE INDEX "muelle_survey_questions_surveyId_position_idx" ON "muelle_survey_questions"("surveyId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "muelle_survey_participants_surveyId_userId_key" ON "muelle_survey_participants"("surveyId", "userId");

-- CreateIndex
CREATE INDEX "muelle_survey_answers_surveyId_idx" ON "muelle_survey_answers"("surveyId");

-- CreateIndex
CREATE UNIQUE INDEX "muelle_survey_answer_values_answerId_questionId_key" ON "muelle_survey_answer_values"("answerId", "questionId");

-- CreateIndex
CREATE INDEX "muelle_survey_answer_values_questionId_idx" ON "muelle_survey_answer_values"("questionId");

-- CreateIndex
CREATE UNIQUE INDEX "muelle_feedback_folio_key" ON "muelle_feedback"("folio");

-- CreateIndex
CREATE INDEX "muelle_feedback_status_idx" ON "muelle_feedback"("status");

-- AddForeignKey
ALTER TABLE "muelle_purchase_quotes" ADD CONSTRAINT "muelle_purchase_quotes_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "muelle_purchase_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_purchase_quotes" ADD CONSTRAINT "muelle_purchase_quotes_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "muelle_suppliers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_calendar_events" ADD CONSTRAINT "muelle_calendar_events_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_calendar_events" ADD CONSTRAINT "muelle_calendar_events_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_surveys" ADD CONSTRAINT "muelle_surveys_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_surveys" ADD CONSTRAINT "muelle_surveys_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_survey_questions" ADD CONSTRAINT "muelle_survey_questions_surveyId_fkey" FOREIGN KEY ("surveyId") REFERENCES "muelle_surveys"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_survey_participants" ADD CONSTRAINT "muelle_survey_participants_surveyId_fkey" FOREIGN KEY ("surveyId") REFERENCES "muelle_surveys"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_survey_participants" ADD CONSTRAINT "muelle_survey_participants_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_survey_answers" ADD CONSTRAINT "muelle_survey_answers_surveyId_fkey" FOREIGN KEY ("surveyId") REFERENCES "muelle_surveys"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_survey_answers" ADD CONSTRAINT "muelle_survey_answers_respondentId_fkey" FOREIGN KEY ("respondentId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_survey_answer_values" ADD CONSTRAINT "muelle_survey_answer_values_answerId_fkey" FOREIGN KEY ("answerId") REFERENCES "muelle_survey_answers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_survey_answer_values" ADD CONSTRAINT "muelle_survey_answer_values_questionId_fkey" FOREIGN KEY ("questionId") REFERENCES "muelle_survey_questions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_feedback" ADD CONSTRAINT "muelle_feedback_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_feedback" ADD CONSTRAINT "muelle_feedback_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_feedback" ADD CONSTRAINT "muelle_feedback_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: proveedores ya usados en órdenes y cotizaciones de la v2.
INSERT INTO "muelle_suppliers" ("id", "name", "active", "updatedAt")
SELECT gen_random_uuid()::text, names.name, true, CURRENT_TIMESTAMP
FROM (
    SELECT DISTINCT btrim("supplier") AS name
    FROM "muelle_quotation_options"
    WHERE "supplier" IS NOT NULL AND btrim("supplier") <> ''
    UNION
    SELECT DISTINCT btrim("supplier") AS name
    FROM "muelle_purchase_orders"
    WHERE "supplier" IS NOT NULL AND btrim("supplier") <> ''
) AS names
ON CONFLICT ("name") DO NOTHING;
