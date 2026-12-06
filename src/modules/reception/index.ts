import type { PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import { ReceptionService } from "./services/reception.service";
import { ReceptionPaymentsService } from "./services/reception-payments.service";
import { NightAuditService } from "./services/night-audit.service";
import { ReceptionReportsService } from "./services/reception-reports.service";
import { ReceptionController } from "./controllers/reception.controller";
import { createReceptionRouter } from "./routes/reception.routes";

export interface ReceptionModuleDeps {
  /** Cliente Prisma inyectable (por defecto el compartido del API). */
  db?: PrismaClient;
}

/**
 * Módulo de recepción (`/reception`): reservas, cobros, caja, cierre del día, reportes, tablero del día y habitaciones
 * disponibles. Reutiliza las habitaciones de `hotel-store`, no las duplica.
 */
export const createReceptionModule = (deps: ReceptionModuleDeps = {}) => {
  const service = new ReceptionService(deps.db ?? prismaClient);
  const payments = new ReceptionPaymentsService(deps.db ?? prismaClient);
  const nightAudit = new NightAuditService(deps.db ?? prismaClient, service.waitlist);
  const reports = new ReceptionReportsService(deps.db ?? prismaClient, service.rates);
  const controller = new ReceptionController(service, payments, nightAudit, reports);
  return { router: createReceptionRouter(controller), service, payments, nightAudit, reports };
};

export default createReceptionModule;
