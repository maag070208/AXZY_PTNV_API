-- Muelle (intranet del hotel): avisos, manuales y órdenes de compra con firmas.
--
-- Migración SOLO aditiva. No toca `users` ni `departments`: las personas y las
-- áreas son las del sistema. Aquí solo viven los roles de Muelle (banderas por
-- persona), el centro de costos/presupuesto por área, los documentos y el flujo
-- de firmas de las órdenes de compra.

-- CreateTable
CREATE TABLE "muelle_person_roles" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "isHead" BOOLEAN NOT NULL DEFAULT false,
    "isPurchasing" BOOLEAN NOT NULL DEFAULT false,
    "isDirection" BOOLEAN NOT NULL DEFAULT false,
    "isAdmin" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "muelle_person_roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_department_budgets" (
    "id" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "costCenter" TEXT,
    "budget" DECIMAL(14,2),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "muelle_department_budgets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_announcements" (
    "id" TEXT NOT NULL,
    "title" VARCHAR(160) NOT NULL,
    "body" VARCHAR(5000) NOT NULL,
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "departmentId" TEXT,
    "authorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "muelle_announcements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_manuals" (
    "id" TEXT NOT NULL,
    "title" VARCHAR(160) NOT NULL,
    "description" VARCHAR(400),
    "kind" TEXT NOT NULL,
    "departmentId" TEXT,
    "fileName" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "mimeType" TEXT,
    "sizeBytes" INTEGER NOT NULL,
    "authorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "muelle_manuals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_purchase_orders" (
    "id" TEXT NOT NULL,
    "folio" TEXT NOT NULL,
    "requesterId" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "priority" TEXT NOT NULL,
    "expenseType" TEXT NOT NULL,
    "requiredDate" DATE,
    "supplier" TEXT,
    "justification" VARCHAR(2000) NOT NULL,
    "urgencyReason" VARCHAR(1000),
    "ticketRef" TEXT,
    "total" DECIMAL(14,2) NOT NULL,
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "muelle_purchase_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_purchase_order_items" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "product" VARCHAR(200) NOT NULL,
    "sku" VARCHAR(60),
    "quantity" DECIMAL(12,3) NOT NULL,
    "unit" VARCHAR(30) NOT NULL,
    "unitPrice" DECIMAL(14,2),

    CONSTRAINT "muelle_purchase_order_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_purchase_order_signatures" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "step" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "comment" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "muelle_purchase_order_signatures_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_purchase_order_attachments" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "mimeType" TEXT,
    "sizeBytes" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "muelle_purchase_order_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "muelle_catalog_items" (
    "id" TEXT NOT NULL,
    "product" VARCHAR(200) NOT NULL,
    "sku" VARCHAR(60),
    "unit" VARCHAR(30) NOT NULL,
    "supplier" TEXT,
    "unitPrice" DECIMAL(14,2),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "muelle_catalog_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "muelle_person_roles_userId_key" ON "muelle_person_roles"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "muelle_department_budgets_departmentId_key" ON "muelle_department_budgets"("departmentId");

-- CreateIndex
CREATE INDEX "muelle_announcements_departmentId_pinned_idx" ON "muelle_announcements"("departmentId", "pinned");

-- CreateIndex
CREATE UNIQUE INDEX "muelle_purchase_orders_folio_key" ON "muelle_purchase_orders"("folio");

-- CreateIndex
CREATE INDEX "muelle_purchase_orders_status_idx" ON "muelle_purchase_orders"("status");

-- CreateIndex
CREATE INDEX "muelle_purchase_orders_departmentId_status_idx" ON "muelle_purchase_orders"("departmentId", "status");

-- CreateIndex
CREATE INDEX "muelle_purchase_orders_requesterId_idx" ON "muelle_purchase_orders"("requesterId");

-- CreateIndex
CREATE INDEX "muelle_purchase_order_signatures_orderId_idx" ON "muelle_purchase_order_signatures"("orderId");

-- CreateIndex
CREATE INDEX "muelle_purchase_order_attachments_orderId_idx" ON "muelle_purchase_order_attachments"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "muelle_catalog_items_product_key" ON "muelle_catalog_items"("product");

-- AddForeignKey
ALTER TABLE "muelle_person_roles" ADD CONSTRAINT "muelle_person_roles_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_department_budgets" ADD CONSTRAINT "muelle_department_budgets_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_announcements" ADD CONSTRAINT "muelle_announcements_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_announcements" ADD CONSTRAINT "muelle_announcements_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_manuals" ADD CONSTRAINT "muelle_manuals_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_manuals" ADD CONSTRAINT "muelle_manuals_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_purchase_orders" ADD CONSTRAINT "muelle_purchase_orders_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_purchase_orders" ADD CONSTRAINT "muelle_purchase_orders_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_purchase_order_items" ADD CONSTRAINT "muelle_purchase_order_items_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "muelle_purchase_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_purchase_order_signatures" ADD CONSTRAINT "muelle_purchase_order_signatures_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "muelle_purchase_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_purchase_order_signatures" ADD CONSTRAINT "muelle_purchase_order_signatures_personId_fkey" FOREIGN KEY ("personId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "muelle_purchase_order_attachments" ADD CONSTRAINT "muelle_purchase_order_attachments_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "muelle_purchase_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
