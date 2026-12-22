import { Router } from "express";
import { authenticate } from "@core/middlewares/auth.middleware";
import { HttpError } from "@core/middlewares/error.middleware";
import { asyncHandler } from "@core/utils/asyncHandler";
import type { MuelleController } from "../controllers/muelle.controller";
import type { MuelleActor } from "../models/entity/muelle.entity";
import type { MuelleRolesService } from "../services/muelle-roles.service";
import type { Router as ExpressRouter } from "express";

export const createMuelleRouter = (
  controller: MuelleController,
  roles: MuelleRolesService,
  v3?: ExpressRouter
): Router => {
  const router = Router();

  const loadActor = asyncHandler(async (req, res, next) => {
    if (!req.user) throw new HttpError(401, "UNAUTHENTICATED");
    res.locals.muelleActor = await roles.actor(req.user.id);
    next();
  });

  const requireAdmin = asyncHandler(async (_req, res, next) => {
    const actor = res.locals.muelleActor as MuelleActor | undefined;
    if (!actor?.isAdmin) throw new HttpError(403, "MUELLE_ADMIN_ONLY");
    next();
  });

  // Portal público: avisos y manuales para todo el hotel, sin iniciar sesión.
  router.get("/public/portal", asyncHandler(controller.publicPortal));
  router.get("/public/announcements/:id/image", asyncHandler(controller.publicAnnouncementImage));
  router.get("/public/manuals/:id/file", asyncHandler(controller.publicDownloadManual));

  router.use(authenticate);
  router.use(loadActor);

  router.get("/me", asyncHandler(controller.me));
  router.get("/summary", asyncHandler(controller.summary));

  router.get("/announcements", asyncHandler(controller.listAnnouncements));
  router.post("/announcements", asyncHandler(controller.createAnnouncement));
  router.patch("/announcements/:id", asyncHandler(controller.updateAnnouncement));
  router.delete("/announcements/:id", asyncHandler(controller.removeAnnouncement));

  router.get("/manuals", asyncHandler(controller.listManuals));
  router.post("/manuals", asyncHandler(controller.uploadManual));
  router.get("/manuals/:id/file", asyncHandler(controller.downloadManual));
  router.patch("/manuals/:id", asyncHandler(controller.updateManual));
  router.delete("/manuals/:id", asyncHandler(controller.removeManual));

  router.get("/purchase-orders", asyncHandler(controller.listOrders));
  router.post("/purchase-orders", asyncHandler(controller.createOrder));
  router.get("/purchase-orders/route", asyncHandler(controller.orderRoute));
  router.get("/purchase-orders/:id", asyncHandler(controller.getOrder));
  router.post("/purchase-orders/:id/approve", asyncHandler(controller.approveOrder));
  router.post("/purchase-orders/:id/reject", asyncHandler(controller.rejectOrder));
  router.post("/purchase-orders/:id/fulfill", asyncHandler(controller.fulfillOrder));
  router.post("/purchase-orders/:id/cancel", asyncHandler(controller.cancelOrder));
  // v3: cotizaciones dentro de la requisición (solo Compras, en pending_purchasing).
  router.post("/purchase-orders/:id/quotes", asyncHandler(controller.addPurchaseQuote));
  router.post(
    "/purchase-orders/:id/quotes/:quoteId/choose",
    asyncHandler(controller.choosePurchaseQuote)
  );
  router.delete("/purchase-orders/:id/quotes/:quoteId", asyncHandler(controller.removePurchaseQuote));
  // v3: el área confirma recepción (fulfilled → received).
  router.post("/purchase-orders/:id/receipt", asyncHandler(controller.confirmReceipt));
  router.get(
    "/purchase-orders/:id/attachments/:attachmentId",
    asyncHandler(controller.downloadAttachment)
  );

  router.get("/quotations", asyncHandler(controller.listQuotations));
  router.post("/quotations", asyncHandler(controller.createQuotation));
  router.get("/quotations/:id", asyncHandler(controller.getQuotation));
  router.post("/quotations/:id/options", asyncHandler(controller.addQuotationOption));
  router.patch("/quotations/:id/options/:optionId", asyncHandler(controller.updateQuotationOption));
  router.post("/quotations/:id/ready", asyncHandler(controller.markQuotationReady));
  router.post("/quotations/:id/choose", asyncHandler(controller.chooseQuotationOption));
  router.post("/quotations/:id/cancel", asyncHandler(controller.cancelQuotation));
  router.get(
    "/quotations/:id/options/:optionId/file",
    asyncHandler(controller.downloadQuotationOption)
  );

  router.get("/catalog", asyncHandler(controller.searchCatalog));

  router.get("/admin/people", requireAdmin, asyncHandler(controller.people));
  router.patch("/admin/people/:userId", requireAdmin, asyncHandler(controller.updatePersonRoles));
  router.get("/admin/departments", requireAdmin, asyncHandler(controller.departments));
  router.put(
    "/admin/departments/:departmentId/budget",
    requireAdmin,
    asyncHandler(controller.updateDepartmentBudget)
  );

  // v3 (proveedores, calendario, encuestas, buzón, inicio): después de la sesión.
  if (v3) router.use(v3);

  return router;
};
