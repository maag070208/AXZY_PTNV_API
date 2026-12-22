-- Apoyo al personal: objetivos, acciones de mejora y puntos. Aditiva, escrita a mano (sin shadow DB).

-- Una sola fila: la meta y los reconocimientos los define RH (vacíos hasta entonces).
CREATE TABLE "muelle_support_settings" (
  "id" TEXT NOT NULL DEFAULT 'default',
  "quarterGoal" INTEGER,
  "rewards" VARCHAR(1000),
  "updatedById" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "muelle_support_settings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "muelle_support_settings_single_row" CHECK ("id" = 'default'),
  CONSTRAINT "muelle_support_settings_goal_positive" CHECK ("quarterGoal" IS NULL OR "quarterGoal" > 0)
);

CREATE TABLE "muelle_support_goals" (
  "id" TEXT NOT NULL,
  "title" VARCHAR(200) NOT NULL,
  "startsOn" DATE NOT NULL,
  "endsOn" DATE NOT NULL,
  "userId" TEXT,
  "departmentId" TEXT,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "muelle_support_goals_pkey" PRIMARY KEY ("id"),
  -- De una persona o de un área, nunca de ambos ni de ninguno.
  CONSTRAINT "muelle_support_goals_one_target" CHECK (("userId" IS NULL) <> ("departmentId" IS NULL)),
  CONSTRAINT "muelle_support_goals_period" CHECK ("endsOn" >= "startsOn")
);

CREATE TABLE "muelle_support_actions" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "goalId" TEXT,
  "description" VARCHAR(500) NOT NULL,
  "points" INTEGER NOT NULL,
  "dueOn" DATE,
  "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "evidenceNote" VARCHAR(1000),
  "evidenceName" TEXT,
  "evidenceKey" TEXT,
  "evidenceMime" TEXT,
  "submittedAt" TIMESTAMP(3),
  "reviewComment" VARCHAR(1000),
  "reviewedById" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "muelle_support_actions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "muelle_support_actions_points_positive" CHECK ("points" > 0),
  CONSTRAINT "muelle_support_actions_status" CHECK ("status" IN ('pending', 'in_review', 'approved', 'returned')),
  -- Nadie aprueba ni regresa sus propias acciones.
  CONSTRAINT "muelle_support_actions_no_self_review" CHECK ("reviewedById" IS NULL OR "reviewedById" <> "userId")
);

CREATE TABLE "muelle_support_points" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  -- Con acción: puntos por aprobarla. Sin acción: corrección de RH.
  "actionId" TEXT,
  "points" INTEGER NOT NULL,
  "reason" VARCHAR(500) NOT NULL,
  "approvedById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "muelle_support_points_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "muelle_support_points_not_zero" CHECK ("points" <> 0),
  CONSTRAINT "muelle_support_points_no_self" CHECK ("approvedById" <> "userId")
);

CREATE INDEX "muelle_support_goals_userId_idx" ON "muelle_support_goals"("userId");
CREATE INDEX "muelle_support_goals_departmentId_idx" ON "muelle_support_goals"("departmentId");
CREATE INDEX "muelle_support_actions_userId_status_idx" ON "muelle_support_actions"("userId", "status");
CREATE INDEX "muelle_support_actions_goalId_idx" ON "muelle_support_actions"("goalId");
CREATE INDEX "muelle_support_points_userId_createdAt_idx" ON "muelle_support_points"("userId", "createdAt");
-- Una acción da puntos una sola vez.
CREATE UNIQUE INDEX "muelle_support_points_actionId_key" ON "muelle_support_points"("actionId");

ALTER TABLE "muelle_support_settings" ADD CONSTRAINT "muelle_support_settings_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "muelle_support_goals" ADD CONSTRAINT "muelle_support_goals_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "muelle_support_goals" ADD CONSTRAINT "muelle_support_goals_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "muelle_support_goals" ADD CONSTRAINT "muelle_support_goals_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "muelle_support_actions" ADD CONSTRAINT "muelle_support_actions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "muelle_support_actions" ADD CONSTRAINT "muelle_support_actions_goalId_fkey" FOREIGN KEY ("goalId") REFERENCES "muelle_support_goals"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "muelle_support_actions" ADD CONSTRAINT "muelle_support_actions_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "muelle_support_actions" ADD CONSTRAINT "muelle_support_actions_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "muelle_support_points" ADD CONSTRAINT "muelle_support_points_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "muelle_support_points" ADD CONSTRAINT "muelle_support_points_actionId_fkey" FOREIGN KEY ("actionId") REFERENCES "muelle_support_actions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "muelle_support_points" ADD CONSTRAINT "muelle_support_points_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
