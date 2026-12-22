import { Router } from "express";
import { asyncHandler } from "@core/utils/asyncHandler";
import type { MuelleV3Controller } from "../controllers/muelle-v3.controller";

/**
 * Rutas v3 de Muelle. Se montan DESPUÉS de `authenticate` y `loadActor`, así que
 * no vuelven a autenticar.
 */
export const createMuelleV3Router = (controller: MuelleV3Controller): Router => {
  const router = Router();

  router.get("/suppliers", asyncHandler(controller.listSuppliers));
  router.post("/suppliers", asyncHandler(controller.createSupplier));
  router.put("/suppliers/:id", asyncHandler(controller.updateSupplier));

  router.get("/calendar-events", asyncHandler(controller.listEvents));
  router.post("/calendar-events", asyncHandler(controller.createEvent));
  router.put("/calendar-events/:id", asyncHandler(controller.updateEvent));
  router.delete("/calendar-events/:id", asyncHandler(controller.removeEvent));

  router.get("/surveys", asyncHandler(controller.listSurveys));
  router.post("/surveys", asyncHandler(controller.createSurvey));
  router.get("/surveys/:id", asyncHandler(controller.getSurvey));
  router.post("/surveys/:id/answers", asyncHandler(controller.answerSurvey));
  router.get("/surveys/:id/results", asyncHandler(controller.surveyResults));
  router.post("/surveys/:id/close", asyncHandler(controller.closeSurvey));

  router.post("/feedback", asyncHandler(controller.createFeedback));
  // Ruta aparte: si la web es más nueva que la API, falla en vez de publicarse por error.
  router.post("/feedback/hr", asyncHandler(controller.createHrFeedback));
  router.get("/feedback", asyncHandler(controller.listFeedback));
  router.patch("/feedback/:id", asyncHandler(controller.reviewFeedback));
  router.put("/feedback/:id/support", asyncHandler(controller.supportFeedback));

  router.get("/home", asyncHandler(controller.home));
  router.get("/directory", asyncHandler(controller.directory));
  router.put("/directory/:id/contact", asyncHandler(controller.updateContact));
  router.get("/areas", asyncHandler(controller.areas));

  return router;
};
