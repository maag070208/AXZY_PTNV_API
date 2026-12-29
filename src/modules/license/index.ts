import { Router } from "express";
import { asyncHandler } from "@core/utils/asyncHandler";
import { getLicenseState } from "@core/license";

/**
 * Estado de licencia para la web. Público a propósito: es solo un booleano de
 * "modo prueba" (sin datos sensibles) y la marca de agua debe poder mostrarse en
 * todas las pantallas, incluida la portada sin sesión.
 */
export const createLicenseModule = (): Router => {
  const router = Router();
  router.get(
    "/status",
    asyncHandler(async (_req, res) => {
      res.set("Cache-Control", "no-store").json(getLicenseState());
    })
  );
  return router;
};
