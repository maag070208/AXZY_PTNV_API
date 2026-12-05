import type { PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import { ReceptionService } from "./services/reception.service";
import { ReceptionController } from "./controllers/reception.controller";
import { createReceptionRouter } from "./routes/reception.routes";

export interface ReceptionModuleDeps {
  /** Cliente Prisma inyectable (por defecto el compartido del API). */
  db?: PrismaClient;
}

/**
 * Módulo de recepción (`/reception`): reservas, tablero del día y habitaciones
 * disponibles. Reutiliza las habitaciones de `hotel-store`, no las duplica.
 */
export const createReceptionModule = (deps: ReceptionModuleDeps = {}) => {
  const service = new ReceptionService(deps.db ?? prismaClient);
  const controller = new ReceptionController(service);
  return { router: createReceptionRouter(controller), service };
};

export default createReceptionModule;
