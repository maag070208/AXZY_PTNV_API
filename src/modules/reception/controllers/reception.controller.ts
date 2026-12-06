import { Request, Response } from "express";
import { paginatedTable, parseTableParams } from "@core/utils/table";
import { idempotencyKeyOf } from "@core/utils/idempotency";
import { scopeOf } from "@core/permissions";
import {
  CashCloseDto,
  CashOpenDto,
  ChargeDto,
  ChargeVoidDto,
  PaymentDto,
  RefundDto,
  TaxProfileDto,
  CompanionDto,
  EarlyCheckInDto,
  LateCheckoutDto,
  MoveRoomDto,
  NoShowDto,
  WalkInDto,
  ReservationCancelDto,
  ReservationCheckInDto,
  ReservationCreateDto,
  ReservationHoldDto,
  ReservationUpdateDto,
} from "../models/dto/reception.dto";
import {
  PackageCreateDto,
  PackageUpdateDto,
  PolicyCreateDto,
  PolicyUpdateDto,
  QuoteQuerySchema,
  QuotaCreateDto,
  QuotaUpdateDto,
  RateCreateDto,
  RateUpdateDto,
  SettingsDto,
  WaitlistCreateDto,
} from "../models/dto/reception-rates.dto";
import {
  GuestQuerySchema,
  KpiQuerySchema,
  NightAuditCloseDto,
  NightAuditReopenDto,
  PrecheckQuerySchema,
} from "../models/dto/reception-audit.dto";
import { z } from "@core/swagger/registry";
import type { ReceptionService } from "../services/reception.service";
import type { ReceptionPaymentsService } from "../services/reception-payments.service";
import type { NightAuditService } from "../services/night-audit.service";
import type { ReceptionReportsService } from "../services/reception-reports.service";

const actorId = (req: Request): string => req.user!.id;

export class ReceptionController {
  constructor(
    private readonly service: ReceptionService,
    private readonly payments: ReceptionPaymentsService,
    private readonly nightAudit: NightAuditService,
    private readonly reports: ReceptionReportsService
  ) {}

  table = async (req: Request, res: Response): Promise<void> => {
    const params = parseTableParams(req.body);
    const { data, total } = await this.service.table(params);
    res.json(paginatedTable(params, data, total));
  };

  get = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.getById(req.params.id));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const input = ReservationCreateDto.parse(req.body);
    res.status(201).json(await this.service.create(input, actorId(req)));
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const input = ReservationUpdateDto.parse(req.body);
    res.json(await this.service.update(req.params.id, input, actorId(req)));
  };

  checkIn = async (req: Request, res: Response): Promise<void> => {
    const input = ReservationCheckInDto.parse(req.body);
    res.json(await this.service.checkIn(req.params.id, input, actorId(req)));
  };

  checkOut = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.checkOut(req.params.id, actorId(req)));
  };

  hold = async (req: Request, res: Response): Promise<void> => {
    const input = ReservationHoldDto.parse(req.body);
    res.json(await this.service.hold(req.params.id, input, actorId(req)));
  };

  confirm = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.confirm(req.params.id, actorId(req)));
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    const input = ReservationCancelDto.parse(req.body ?? {});
    res.json(await this.service.cancel(req.params.id, input, actorId(req)));
  };

  walkIn = async (req: Request, res: Response): Promise<void> => {
    const input = WalkInDto.parse(req.body);
    const key = idempotencyKeyOf(req, false);
    res.status(201).json(await this.service.walkIn(input, actorId(req), key));
  };

  listGuests = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.listGuests(req.params.id));
  };

  addGuest = async (req: Request, res: Response): Promise<void> => {
    const input = CompanionDto.parse(req.body);
    res.status(201).json(await this.service.addGuest(req.params.id, input, actorId(req)));
  };

  removeGuest = async (req: Request, res: Response): Promise<void> => {
    await this.service.removeGuest(req.params.id, req.params.guestId, actorId(req));
    res.status(204).send();
  };

  noShow = async (req: Request, res: Response): Promise<void> => {
    const input = NoShowDto.parse(req.body ?? {});
    res.json(await this.service.noShow(req.params.id, input, actorId(req)));
  };

  moveRoom = async (req: Request, res: Response): Promise<void> => {
    const input = MoveRoomDto.parse(req.body);
    res.json(await this.service.moveRoom(req.params.id, input, actorId(req)));
  };

  earlyCheckIn = async (req: Request, res: Response): Promise<void> => {
    const input = EarlyCheckInDto.parse(req.body);
    res.json(await this.service.setEarlyCheckIn(req.params.id, input, actorId(req)));
  };

  lateCheckout = async (req: Request, res: Response): Promise<void> => {
    const input = LateCheckoutDto.parse(req.body);
    res.json(await this.service.setLateCheckout(req.params.id, input, actorId(req)));
  };

  issuePass = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.issuePass(req.params.id, actorId(req)));
  };

  getPass = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.getPass(req.params.code));
  };

  events = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.events(req.params.id));
  };

  roomTypes = async (_req: Request, res: Response): Promise<void> => {
    res.json(await this.service.roomTypes());
  };

  dashboard = async (req: Request, res: Response): Promise<void> => {
    const date = typeof req.query.date === "string" && req.query.date !== "" ? req.query.date : null;
    res.json(await this.service.dashboard(date, actorId(req)));
  };

  availableRooms = async (req: Request, res: Response): Promise<void> => {
    const from = typeof req.query.from === "string" && req.query.from !== "" ? req.query.from : null;
    const to = typeof req.query.to === "string" && req.query.to !== "" ? req.query.to : null;
    res.json(await this.service.availableRooms(from, to));
  };

  // ── Cuenta, cobros y caja ──────────────────────────────────────────────────

  account = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.payments.getAccount(req.params.id));
  };

  addCharge = async (req: Request, res: Response): Promise<void> => {
    const input = ChargeDto.parse(req.body);
    res.status(201).json(await this.payments.addCharge(req.params.id, input, actorId(req)));
  };

  voidCharge = async (req: Request, res: Response): Promise<void> => {
    const input = ChargeVoidDto.parse(req.body);
    res.json(await this.payments.voidCharge(req.params.chargeId, input.reason, actorId(req)));
  };

  recordPayment = async (req: Request, res: Response): Promise<void> => {
    const key = idempotencyKeyOf(req, true);
    const input = PaymentDto.parse(req.body);
    res.status(201).json(await this.payments.recordPayment(req.params.id, input, key, actorId(req)));
  };

  refund = async (req: Request, res: Response): Promise<void> => {
    const key = idempotencyKeyOf(req, true);
    const input = RefundDto.parse(req.body);
    res.status(201).json(await this.payments.refund(req.params.paymentId, input, key, actorId(req)));
  };

  upsertTaxProfile = async (req: Request, res: Response): Promise<void> => {
    const input = TaxProfileDto.parse(req.body);
    res.json(await this.payments.upsertTaxProfile(req.params.id, input, actorId(req)));
  };

  currentCash = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.payments.current(actorId(req)));
  };

  openCash = async (req: Request, res: Response): Promise<void> => {
    const input = CashOpenDto.parse(req.body);
    res.status(201).json(await this.payments.openSession(input, actorId(req)));
  };

  closeCash = async (req: Request, res: Response): Promise<void> => {
    const input = CashCloseDto.parse(req.body);
    const canSupervise = scopeOf(req.user!, "reception.refund") !== "NONE";
    res.json(await this.payments.closeSession(req.params.id, input, actorId(req), canSupervise));
  };

  cashTable = async (req: Request, res: Response): Promise<void> => {
    const params = parseTableParams(req.body);
    const { data, total } = await this.payments.sessionsTable(params);
    res.json(paginatedTable(params, data, total));
  };

  cashDetail = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.payments.sessionDetail(req.params.id));
  };

  // ── Tarifas, paquetes, cupos, políticas y ajustes (Fase 4) ─────────────────

  listPolicies = async (req: Request, res: Response): Promise<void> => {
    const all = req.query.all === "1" || req.query.all === "true";
    res.json(await this.service.rates.listPolicies(all));
  };

  createPolicy = async (req: Request, res: Response): Promise<void> => {
    res.status(201).json(await this.service.rates.createPolicy(PolicyCreateDto.parse(req.body), actorId(req)));
  };

  updatePolicy = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.rates.updatePolicy(req.params.id, PolicyUpdateDto.parse(req.body), actorId(req)));
  };

  ratesTable = async (req: Request, res: Response): Promise<void> => {
    const params = parseTableParams(req.body);
    const { data, total } = await this.service.rates.ratesTable(params);
    res.json(paginatedTable(params, data, total));
  };

  getRate = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.rates.getRate(req.params.id));
  };

  createRate = async (req: Request, res: Response): Promise<void> => {
    res.status(201).json(await this.service.rates.createRate(RateCreateDto.parse(req.body), actorId(req)));
  };

  updateRate = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.rates.updateRate(req.params.id, RateUpdateDto.parse(req.body), actorId(req)));
  };

  packagesTable = async (req: Request, res: Response): Promise<void> => {
    const params = parseTableParams(req.body);
    const { data, total } = await this.service.rates.packagesTable(params);
    res.json(paginatedTable(params, data, total));
  };

  getPackage = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.rates.getPackage(req.params.id));
  };

  createPackage = async (req: Request, res: Response): Promise<void> => {
    res.status(201).json(await this.service.rates.createPackage(PackageCreateDto.parse(req.body), actorId(req)));
  };

  updatePackage = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.rates.updatePackage(req.params.id, PackageUpdateDto.parse(req.body), actorId(req)));
  };

  listQuotas = async (req: Request, res: Response): Promise<void> => {
    const roomTypeId = typeof req.query.roomTypeId === "string" && req.query.roomTypeId !== "" ? req.query.roomTypeId : null;
    res.json(await this.service.rates.listQuotas(roomTypeId));
  };

  createQuota = async (req: Request, res: Response): Promise<void> => {
    res.status(201).json(await this.service.rates.createQuota(QuotaCreateDto.parse(req.body), actorId(req)));
  };

  updateQuota = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.rates.updateQuota(req.params.id, QuotaUpdateDto.parse(req.body), actorId(req)));
  };

  deleteQuota = async (req: Request, res: Response): Promise<void> => {
    await this.service.rates.deleteQuota(req.params.id, actorId(req));
    res.status(204).send();
  };

  getSettings = async (_req: Request, res: Response): Promise<void> => {
    res.json(await this.service.rates.getSettings());
  };

  updateSettings = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.rates.updateSettings(SettingsDto.parse(req.body), actorId(req)));
  };

  quote = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.rates.quote(QuoteQuerySchema.parse(req.query)));
  };

  cancellationQuote = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.rates.reservationCancellationQuote(req.params.id));
  };

  occupancyForecast = async (req: Request, res: Response): Promise<void> => {
    const { days } = z
      .object({ days: z.coerce.number().int().min(1).max(60).default(7) })
      .parse(req.query);
    res.json(await this.service.rates.occupancyForecast(days));
  };

  waitlistTable = async (req: Request, res: Response): Promise<void> => {
    const params = parseTableParams(req.body);
    const { data, total } = await this.service.waitlistTable(params);
    res.json(paginatedTable(params, data, total));
  };

  createWaitlist = async (req: Request, res: Response): Promise<void> => {
    res.status(201).json(await this.service.createWaitlist(WaitlistCreateDto.parse(req.body), actorId(req)));
  };

  cancelWaitlist = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.cancelWaitlist(req.params.id, actorId(req)));
  };

  // ── Fase 6: cierre del día, reportes e historial ───────────────────────────

  businessDay = async (_req: Request, res: Response): Promise<void> => {
    const state = await this.nightAudit.businessDay();
    res.json({ date: state.date, closed: state.closed, ...(state.auditId ? { auditId: state.auditId } : {}) });
  };

  auditPrecheck = async (req: Request, res: Response): Promise<void> => {
    const query = PrecheckQuerySchema.parse(req.query);
    res.json(await this.nightAudit.precheck(query.date, query.markNoShows === "true"));
  };

  auditClose = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.nightAudit.close(NightAuditCloseDto.parse(req.body), actorId(req)));
  };

  auditReopen = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.nightAudit.reopen(req.params.id, NightAuditReopenDto.parse(req.body), actorId(req)));
  };

  auditTable = async (req: Request, res: Response): Promise<void> => {
    const params = parseTableParams(req.body);
    const { data, total } = await this.nightAudit.table(params);
    res.json(paginatedTable(params, data, total));
  };

  auditDetail = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.nightAudit.detail(req.params.id));
  };

  kpis = async (req: Request, res: Response): Promise<void> => {
    const { from, to } = KpiQuerySchema.parse(req.query);
    res.json(await this.reports.kpis(from, to));
  };

  guestHistory = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.reports.guestHistory(GuestQuerySchema.parse(req.query).q));
  };
}
