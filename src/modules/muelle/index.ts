import type { PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import type { NotificationPort } from "@modules/notifications";
import { MuelleController } from "./controllers/muelle.controller";
import { createMuelleRouter } from "./routes/muelle.routes";
import { MuelleAdminService } from "./services/muelle-admin.service";
import { MuelleAnnouncementsService } from "./services/muelle-announcements.service";
import { MuelleCatalogService } from "./services/muelle-catalog.service";
import { MuelleManualsService } from "./services/muelle-manuals.service";
import { MuelleNotifier } from "./services/muelle-notifier.service";
import { MuelleOrdersService } from "./services/muelle-orders.service";
import { MuelleQuotationsService } from "./services/muelle-quotations.service";
import { MuelleRolesService } from "./services/muelle-roles.service";

export interface MuelleModuleDeps {
  db?: PrismaClient;
  notifications: NotificationPort;
}

/**
 * Muelle (`/muelle`): avisos, manuales y órdenes de compra con firmas.
 * No tiene login ni permisos propios: usa la sesión de RESPONSIVA y las
 * banderas de `muelle_person_roles`; el servidor valida cada acción.
 */
export const createMuelleModule = (deps: MuelleModuleDeps) => {
  const db = deps.db ?? prismaClient;
  const roles = new MuelleRolesService(db);
  const catalog = new MuelleCatalogService(db);
  const notifier = new MuelleNotifier(deps.notifications, roles);
  const orders = new MuelleOrdersService(db, roles, catalog, notifier);
  const announcements = new MuelleAnnouncementsService(db, roles);
  const manuals = new MuelleManualsService(db, roles);
  const admin = new MuelleAdminService(db);
  const quotations = new MuelleQuotationsService(db, roles, orders, notifier);
  const controller = new MuelleController(
    roles,
    orders,
    announcements,
    manuals,
    admin,
    catalog,
    quotations
  );

  return { router: createMuelleRouter(controller, roles), roles };
};

export default createMuelleModule;
