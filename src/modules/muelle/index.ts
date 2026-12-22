import type { PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import type { NotificationPort } from "@modules/notifications";
import { MuelleController } from "./controllers/muelle.controller";
import { createMuelleRouter } from "./routes/muelle.routes";
import { MuelleV3Controller } from "./controllers/muelle-v3.controller";
import { createMuelleV3Router } from "./routes/muelle-v3.routes";
import { MuelleSuppliersService } from "./services/muelle-suppliers.service";
import { MuelleCalendarService } from "./services/muelle-calendar.service";
import { MuelleSurveysService } from "./services/muelle-surveys.service";
import { MuelleFeedbackService } from "./services/muelle-feedback.service";
import { MuelleSupportService } from "./services/muelle-support.service";
import { MuelleHomeService } from "./services/muelle-home.service";
import { MuelleAdminService } from "./services/muelle-admin.service";
import { MuelleAnnouncementsService } from "./services/muelle-announcements.service";
import { MuelleCatalogService } from "./services/muelle-catalog.service";
import { MuelleManualsService } from "./services/muelle-manuals.service";
import { MuelleNotifier } from "./services/muelle-notifier.service";
import { MuelleOrdersService } from "./services/muelle-orders.service";
import { MuelleRolesService } from "./services/muelle-roles.service";

export interface MuelleModuleDeps {
  db?: PrismaClient;
  notifications: NotificationPort;
}

/**
 * Muelle (`/muelle`): avisos, manuales y requisiciones de compra con firmas.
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
  const controller = new MuelleController(
    roles,
    orders,
    announcements,
    manuals,
    admin,
    catalog
  );

  const suppliers = new MuelleSuppliersService(db);
  const calendar = new MuelleCalendarService(db);
  const surveys = new MuelleSurveysService(db, notifier);
  const feedback = new MuelleFeedbackService(db, roles, notifier);
  const support = new MuelleSupportService(db, roles, notifier);
  const home = new MuelleHomeService(db, calendar, surveys);
  const v3Controller = new MuelleV3Controller({ suppliers, calendar, surveys, feedback, home, support });

  return { router: createMuelleRouter(controller, roles, createMuelleV3Router(v3Controller)), roles };
};

export default createMuelleModule;
