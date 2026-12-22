import type { Request, Response } from "express";
import { HttpError } from "@core/middlewares/error.middleware";
import {
  MuelleAnnouncementCreateDto,
  MuelleAnnouncementListDto,
  MuelleAnnouncementUpdateDto,
  MuelleDepartmentBudgetDto,
  MuelleFulfillDto,
  MuelleManualCreateDto,
  MuelleOrderCommentDto,
  MuelleOrderCreateDto,
  MuellePurchaseQuoteCreateDto,
  MuelleManualUpdateDto,
  MuelleOrderRejectDto,
  MuellePersonRolesDto,
  MuelleQuotationChooseDto,
  MuelleQuotationCreateDto,
  MuelleQuotationOptionDto,
} from "../models/dto/muelle.dto";
import { MUELLE_GUEST, type MuelleActor } from "../models/entity/muelle.entity";
import { MuelleAdminService } from "../services/muelle-admin.service";
import { MuelleAnnouncementsService } from "../services/muelle-announcements.service";
import { MuelleCatalogService } from "../services/muelle-catalog.service";
import { MuelleManualsService } from "../services/muelle-manuals.service";
import { MuelleOrdersService } from "../services/muelle-orders.service";
import { MuelleQuotationsService } from "../services/muelle-quotations.service";
import { MuelleRolesService } from "../services/muelle-roles.service";
import { contentDisposition } from "@core/utils/contentDisposition";

const OPEN_VIEWS = ["mine", "to_sign", "all"] as const;
const QUOTATION_VIEWS = ["mine", "to_attend", "all"] as const;

const actorOf = (res: Response): MuelleActor => {
  const actor = res.locals.muelleActor as MuelleActor | undefined;
  if (!actor) throw new HttpError(401, "UNAUTHENTICATED");
  return actor;
};

const sendFile = (
  res: Response,
  file: { buffer: Buffer; fileName: string; mimeType: string | null }
) => {
  res.setHeader("Content-Type", file.mimeType || "application/octet-stream");
  res.setHeader("Content-Disposition", contentDisposition("attachment", file.fileName));
  res.setHeader("Content-Length", file.buffer.length);
  res.send(file.buffer);
};

export class MuelleController {
  constructor(
    private readonly roles: MuelleRolesService,
    private readonly orders: MuelleOrdersService,
    private readonly announcements: MuelleAnnouncementsService,
    private readonly manuals: MuelleManualsService,
    private readonly admin: MuelleAdminService,
    private readonly catalog: MuelleCatalogService,
    private readonly quotations: MuelleQuotationsService
  ) {}

  me = async (_req: Request, res: Response) => {
    const actor = actorOf(res);
    const budget = await this.admin.budgetOf(actor.departmentId);
    res.json({
      person: {
        id: actor.id,
        username: actor.username,
        name: actor.name,
        departmentId: actor.departmentId,
        departmentName: actor.departmentName,
        costCenter: budget.costCenter,
        budget: budget.budget,
      },
      roles: {
        isHead: actor.isHead,
        isManager: actor.isManager,
        isPurchasing: actor.isPurchasing,
        isDirection: actor.isDirection,
        isAdmin: actor.isAdmin,
        isFeedbackReviewer: actor.isFeedbackReviewer,
      },
      permissions: this.roles.permissionsOf(actor),
    });
  };

  summary = async (_req: Request, res: Response) => {
    const actor = actorOf(res);
    const [announcements, announcementsCount, announcementsThisWeek, orders, quotations, area, manuals] =
      await Promise.all([
        this.announcements.recent(actor, 4),
        this.announcements.count(actor),
        this.announcements.countThisWeek(),
        this.orders.summary(actor),
        this.quotations.summary(actor),
        this.orders.areaPanel(actor),
        this.manuals.portal(actor),
      ]);
    res.json({
      announcements,
      counts: {
        announcements: announcementsCount,
        announcementsThisWeek,
        myOrders: orders.myOrdersCount,
        toSign: orders.toSign.count,
        myQuotations: quotations.myOpen,
        toAttendQuotations: quotations.toAttend,
      },
      myOrders: orders.myOrders,
      toSign: orders.toSign,
      area: area && { ...area, quotations: quotations.areaOpen },
      manuals,
      myQuotations: quotations.mine,
      permissions: this.roles.permissionsOf(actor),
    });
  };

  // --- Portal público (sin sesión) --------------------------------------------

  /** Lo que ve un visitante: avisos del hotel y manuales para todos. */
  publicPortal = async (_req: Request, res: Response) => {
    const [announcements, manuals] = await Promise.all([
      this.announcements.recent(MUELLE_GUEST, 6, true),
      this.manuals.portal(MUELLE_GUEST),
    ]);
    res.json({ announcements, manuals: manuals.public });
  };

  publicDownloadManual = async (req: Request, res: Response) => {
    sendFile(res, await this.manuals.download(MUELLE_GUEST, req.params.id));
  };

  publicAnnouncementImage = async (req: Request, res: Response) => {
    const file = await this.announcements.portalImage(req.params.id);
    res.setHeader("Content-Type", file.mimeType || "application/octet-stream");
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("Content-Length", file.buffer.length);
    res.send(file.buffer);
  };

  // --- Avisos -----------------------------------------------------------------

  listAnnouncements = async (req: Request, res: Response) => {
    const input = MuelleAnnouncementListDto.parse(req.query);
    res.json(await this.announcements.list(actorOf(res), input));
  };

  createAnnouncement = async (req: Request, res: Response) => {
    const input = MuelleAnnouncementCreateDto.parse(req.body);
    const row = await this.announcements.create(actorOf(res), input);
    res.status(201).json(row);
  };

  updateAnnouncement = async (req: Request, res: Response) => {
    const input = MuelleAnnouncementUpdateDto.parse(req.body);
    res.json(await this.announcements.update(actorOf(res), req.params.id, input));
  };

  removeAnnouncement = async (req: Request, res: Response) => {
    res.json(await this.announcements.remove(actorOf(res), req.params.id));
  };

  // --- Manuales ---------------------------------------------------------------

  listManuals = async (_req: Request, res: Response) => {
    res.json(await this.manuals.list(actorOf(res)));
  };

  uploadManual = async (req: Request, res: Response) => {
    const input = MuelleManualCreateDto.parse(req.body);
    const row = await this.manuals.upload(actorOf(res), input);
    res.status(201).json(row);
  };

  downloadManual = async (req: Request, res: Response) => {
    const file = await this.manuals.download(actorOf(res), req.params.id);
    sendFile(res, file);
  };

  updateManual = async (req: Request, res: Response) => {
    const input = MuelleManualUpdateDto.parse(req.body);
    res.json(await this.manuals.update(actorOf(res), req.params.id, input));
  };

  removeManual = async (req: Request, res: Response) => {
    res.json(await this.manuals.remove(actorOf(res), req.params.id));
  };

  // --- Órdenes ----------------------------------------------------------------

  listOrders = async (req: Request, res: Response) => {
    const raw = typeof req.query.view === "string" ? req.query.view : "mine";
    const view = (OPEN_VIEWS as readonly string[]).includes(raw)
      ? (raw as (typeof OPEN_VIEWS)[number])
      : null;
    if (!view) throw new HttpError(400, "MUELLE_INVALID_VIEW");
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    res.json(await this.orders.list(actorOf(res), view, q));
  };

  getOrder = async (req: Request, res: Response) => {
    res.json(await this.orders.get(actorOf(res), req.params.id));
  };

  orderRoute = async (_req: Request, res: Response) => {
    res.json(await this.orders.route(actorOf(res)));
  };

  createOrder = async (req: Request, res: Response) => {
    const input = MuelleOrderCreateDto.parse(req.body);
    const order = await this.orders.create(actorOf(res), input);
    res.status(201).json(order);
  };

  approveOrder = async (req: Request, res: Response) => {
    const input = MuelleOrderCommentDto.parse(req.body);
    res.json(await this.orders.approve(actorOf(res), req.params.id, input.comment));
  };

  rejectOrder = async (req: Request, res: Response) => {
    const input = MuelleOrderRejectDto.parse(req.body);
    res.json(await this.orders.reject(actorOf(res), req.params.id, input.comment));
  };

  fulfillOrder = async (req: Request, res: Response) => {
    const input = MuelleFulfillDto.parse(req.body);
    res.json(await this.orders.fulfill(actorOf(res), req.params.id, input));
  };

  addPurchaseQuote = async (req: Request, res: Response) => {
    const input = MuellePurchaseQuoteCreateDto.parse(req.body);
    res.status(201).json(await this.orders.addPurchaseQuote(actorOf(res), req.params.id, input));
  };

  choosePurchaseQuote = async (req: Request, res: Response) => {
    res.json(await this.orders.choosePurchaseQuote(actorOf(res), req.params.id, req.params.quoteId));
  };

  removePurchaseQuote = async (req: Request, res: Response) => {
    res.json(await this.orders.removePurchaseQuote(actorOf(res), req.params.id, req.params.quoteId));
  };

  confirmReceipt = async (req: Request, res: Response) => {
    const input = MuelleOrderCommentDto.parse(req.body);
    res.json(await this.orders.confirmReceipt(actorOf(res), req.params.id, input.comment));
  };

  cancelOrder = async (req: Request, res: Response) => {
    const input = MuelleOrderCommentDto.parse(req.body);
    res.json(await this.orders.cancel(actorOf(res), req.params.id, input.comment));
  };

  downloadAttachment = async (req: Request, res: Response) => {
    const file = await this.orders.attachment(
      actorOf(res),
      req.params.id,
      req.params.attachmentId
    );
    sendFile(res, file);
  };

  // --- Cotizaciones -----------------------------------------------------------

  listQuotations = async (req: Request, res: Response) => {
    const raw = typeof req.query.view === "string" ? req.query.view : "mine";
    const view = (QUOTATION_VIEWS as readonly string[]).includes(raw)
      ? (raw as (typeof QUOTATION_VIEWS)[number])
      : null;
    if (!view) throw new HttpError(400, "MUELLE_INVALID_VIEW");
    res.json(await this.quotations.list(actorOf(res), view));
  };

  getQuotation = async (req: Request, res: Response) => {
    res.json(await this.quotations.get(actorOf(res), req.params.id));
  };

  createQuotation = async (req: Request, res: Response) => {
    const input = MuelleQuotationCreateDto.parse(req.body);
    const row = await this.quotations.create(actorOf(res), input);
    res.status(201).json(row);
  };

  addQuotationOption = async (req: Request, res: Response) => {
    const input = MuelleQuotationOptionDto.parse(req.body);
    res.json(await this.quotations.addOption(actorOf(res), req.params.id, input));
  };

  updateQuotationOption = async (req: Request, res: Response) => {
    const input = MuelleQuotationOptionDto.parse(req.body);
    res.json(await this.quotations.updateOption(actorOf(res), req.params.id, req.params.optionId, input));
  };

  markQuotationReady = async (req: Request, res: Response) => {
    res.json(await this.quotations.markReady(actorOf(res), req.params.id));
  };

  chooseQuotationOption = async (req: Request, res: Response) => {
    const input = MuelleQuotationChooseDto.parse(req.body);
    res.json(await this.quotations.choose(actorOf(res), req.params.id, input.optionId));
  };

  cancelQuotation = async (req: Request, res: Response) => {
    res.json(await this.quotations.cancel(actorOf(res), req.params.id));
  };

  downloadQuotationOption = async (req: Request, res: Response) => {
    const file = await this.quotations.downloadOption(
      actorOf(res),
      req.params.id,
      req.params.optionId
    );
    sendFile(res, file);
  };

  // --- Catálogo ---------------------------------------------------------------

  searchCatalog = async (req: Request, res: Response) => {
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    res.json(await this.catalog.search(q));
  };

  // --- Administración ---------------------------------------------------------

  people = async (_req: Request, res: Response) => {
    res.json(await this.admin.people());
  };

  updatePersonRoles = async (req: Request, res: Response) => {
    const input = MuellePersonRolesDto.parse(req.body);
    res.json(await this.admin.setRoles(req.params.userId, input));
  };

  departments = async (_req: Request, res: Response) => {
    res.json(await this.admin.departments());
  };

  updateDepartmentBudget = async (req: Request, res: Response) => {
    const input = MuelleDepartmentBudgetDto.parse(req.body);
    res.json(await this.admin.setBudget(req.params.departmentId, input));
  };
}
