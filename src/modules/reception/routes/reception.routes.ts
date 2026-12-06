import { Router } from "express";
import { authenticate, requiresPermission } from "@core/middlewares/auth.middleware";
import { asyncHandler } from "@core/utils/asyncHandler";
import { registerPath, z } from "@core/swagger/registry";
import {
  CashCloseDto,
  CashOpenDto,
  CashSessionSummarySchema,
  CashSessionTableResponseSchema,
  ChargeDto,
  ChargeVoidDto,
  PaymentDto,
  RefundDto,
  ReservationAccountSchema,
  TaxProfileDto,
  TaxProfileSchema,
  AvailableRoomSchema,
  CompanionDto,
  EarlyCheckInDto,
  LateCheckoutDto,
  MoveRoomDto,
  NoShowDto,
  ReservationEventSchema,
  ReservationGuestSchema,
  ReservationPassSchema,
  WalkInDto,
  ReceptionDashboardSchema,
  ReservationCancelDto,
  ReservationCheckInDto,
  ReservationCreateDto,
  ReservationDetailSchema,
  ReservationHoldDto,
  ReservationTableResponseSchema,
  ReservationUpdateDto,
  RoomTypeOptionSchema,
  ReservedTableQuerySchema,
} from "../models/dto/reception.dto";
import {
  CancellationQuoteSchema,
  ForecastSchema,
  PackageCreateDto,
  PackageSchema,
  PackageTableResponseSchema,
  PackageUpdateDto,
  PolicyCreateDto,
  PolicySchema,
  PolicyUpdateDto,
  QuoteQuerySchema,
  QuoteSchema,
  QuotaCreateDto,
  QuotaSchema,
  QuotaUpdateDto,
  RateCreateDto,
  RateSchema,
  RateTableResponseSchema,
  RateUpdateDto,
  SettingsDto,
  SettingsSchema,
  WaitlistCreateDto,
  WaitlistSchema,
  WaitlistTableResponseSchema,
} from "../models/dto/reception-rates.dto";
import {
  BusinessDaySchema,
  GuestHistorySchema,
  GuestQuerySchema,
  KpiQuerySchema,
  KpiReportSchema,
  NightAuditCloseDto,
  NightAuditDetailSchema,
  NightAuditPrecheckSchema,
  NightAuditReopenDto,
  NightAuditTableResponseSchema,
  PrecheckQuerySchema,
} from "../models/dto/reception-audit.dto";
import type { ReceptionController } from "../controllers/reception.controller";

const bearer = [{ bearerAuth: [] }];
const idParam = { in: "path" as const, name: "id", required: true, schema: { type: "string" as const } };

const idempotencyHeader = {
  in: "header" as const,
  name: "Idempotency-Key",
  required: true,
  description: "8 to 100 letters, digits, - or _. A repeated key returns the first result without duplicating.",
  schema: { type: "string" as const },
};

const jsonBody = (schema: Parameters<typeof registerPath>[0] extends infer _T ? never : never) => schema;
void jsonBody;

export const createReceptionRouter = (controller: ReceptionController): Router => {
  const router = Router();

  registerPath({
    method: "post",
    path: "/reception/reservations/table",
    tags: ["Reception"],
    summary: "Server-side table of reservations",
    description:
      "Filters: `folio` (text), `guest` (name/phone/email), `status` (catalog), " +
      "`arrivalDate` and `departureDate` (day ranges), `room` (room number). " +
      "Sort by folio, guest, arrival, departure, status or createdAt.",
    security: bearer,
    request: {
      body: { required: true, content: { "application/json": { schema: ReservedTableQuerySchema } } },
    },
    responses: {
      200: {
        description: "Reservations page",
        content: { "application/json": { schema: ReservationTableResponseSchema } },
      },
      400: { description: "Invalid filter (INVALID_FILTER / INVALID_RANGE)" },
    },
  });

  registerPath({
    method: "get",
    path: "/reception/reservations/{id}",
    tags: ["Reception"],
    summary: "Reservation detail with room and room type",
    security: bearer,
    parameters: [idParam],
    responses: {
      200: {
        description: "Reservation",
        content: { "application/json": { schema: ReservationDetailSchema } },
      },
      404: { description: "Reservation not found" },
    },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations",
    tags: ["Reception"],
    summary: "Create a reservation",
    description:
      "The API assigns the `PN-00001` folio from `document_sequences` and computes " +
      "`totalAmount` = nights × nightlyRate. Without `holdMinutes` the reservation " +
      "starts CONFIRMED; with `roomId` + `holdMinutes` it starts PENDING holding " +
      "that room (409 `ROOM_TAKEN` if another active reservation overlaps).",
    security: bearer,
    request: {
      body: { required: true, content: { "application/json": { schema: ReservationCreateDto } } },
    },
    responses: {
      201: {
        description: "Reservation created",
        content: { "application/json": { schema: ReservationDetailSchema } },
      },
      400: { description: "Invalid body" },
      404: { description: "Room type not found" },
      422: { description: "Invalid dates or guest count" },
    },
  });

  registerPath({
    method: "patch",
    path: "/reception/reservations/{id}",
    tags: ["Reception"],
    summary: "Edit a reservation before check-in",
    security: bearer,
    parameters: [idParam],
    request: {
      body: { required: true, content: { "application/json": { schema: ReservationUpdateDto } } },
    },
    responses: {
      200: {
        description: "Reservation updated",
        content: { "application/json": { schema: ReservationDetailSchema } },
      },
      404: { description: "Reservation not found" },
      409: { description: "RESERVATION_LOCKED (already checked in or closed)" },
      422: { description: "Invalid dates or guest count" },
    },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations/{id}/hold",
    tags: ["Reception"],
    summary: "Hold a room for a PENDING reservation (no double booking)",
    description:
      "Locks the room row, rejects an overlapping active reservation with 409 " +
      "`ROOM_TAKEN` and sets `holdExpiresAt` (1..120 minutes, default 15). The " +
      "expired hold releases the room and the row is swept to EXPIRED.",
    security: bearer,
    parameters: [idParam],
    request: {
      body: { required: true, content: { "application/json": { schema: ReservationHoldDto } } },
    },
    responses: {
      200: {
        description: "Reservation holding the room",
        content: { "application/json": { schema: ReservationDetailSchema } },
      },
      404: { description: "Reservation or room not found" },
      409: { description: "ROOM_TAKEN / RESERVATION_LOCKED" },
    },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations/{id}/confirm",
    tags: ["Reception"],
    summary: "Confirm a held reservation (payment approved)",
    description:
      "PENDING → CONFIRMED. If the hold expired and another reservation already " +
      "took the room, responds 409 `ROOM_TAKEN` instead of confirming.",
    security: bearer,
    parameters: [idParam],
    responses: {
      200: {
        description: "Confirmed reservation",
        content: { "application/json": { schema: ReservationDetailSchema } },
      },
      404: { description: "Reservation not found" },
      409: { description: "RESERVATION_LOCKED / ROOM_TAKEN" },
    },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations/{id}/check-in",
    tags: ["Reception"],
    summary: "Check in a reservation and assign its room",
    security: bearer,
    parameters: [idParam],
    request: {
      body: { required: true, content: { "application/json": { schema: ReservationCheckInDto } } },
    },
    responses: {
      200: {
        description: "Reservation checked in; room set to OCCUPIED",
        content: { "application/json": { schema: ReservationDetailSchema } },
      },
      404: { description: "Reservation or room not found" },
      409: {
        description:
          "RESERVATION_LOCKED | ROOM_TAKEN (overlapping active reservation) | ROOM_NOT_AVAILABLE",
      },
    },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations/{id}/check-out",
    tags: ["Reception"],
    summary: "Check out a checked-in reservation (room set to CLEANING)",
    security: bearer,
    parameters: [idParam],
    responses: {
      200: {
        description: "Reservation checked out",
        content: { "application/json": { schema: ReservationDetailSchema } },
      },
      404: { description: "Reservation not found" },
      409: { description: "RESERVATION_LOCKED (not CHECKED_IN)" },
    },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations/{id}/cancel",
    tags: ["Reception"],
    summary: "Cancel a PENDING or CONFIRMED reservation (kept as CANCELLED)",
    security: bearer,
    parameters: [idParam],
    request: {
      body: { required: false, content: { "application/json": { schema: ReservationCancelDto } } },
    },
    responses: {
      200: {
        description: "Reservation cancelled",
        content: { "application/json": { schema: ReservationDetailSchema } },
      },
      404: { description: "Reservation not found" },
      409: { description: "RESERVATION_LOCKED" },
    },
  });

  registerPath({
    method: "get",
    path: "/reception/dashboard",
    tags: ["Reception"],
    summary: "Reception dashboard for a day (defaults to today in the system time zone)",
    security: bearer,
    parameters: [
      { in: "query", name: "date", required: false, schema: { type: "string", example: "2026-12-05" } },
    ],
    responses: {
      200: {
        description: "Arrivals, departures, in-house guests and room occupancy",
        content: { "application/json": { schema: ReceptionDashboardSchema } },
      },
      400: { description: "Invalid date" },
    },
  });

  registerPath({
    method: "get",
    path: "/reception/room-types",
    tags: ["Reception"],
    summary: "Active room types for the reservation form",
    security: bearer,
    responses: {
      200: {
        description: "Room types",
        content: { "application/json": { schema: RoomTypeOptionSchema.array() } },
      },
    },
  });

  registerPath({
    method: "get",
    path: "/reception/rooms/available",
    tags: ["Reception"],
    summary: "AVAILABLE rooms without an active reservation overlapping [from, to)",
    security: bearer,
    parameters: [
      { in: "query", name: "from", required: false, schema: { type: "string", example: "2026-12-05" } },
      { in: "query", name: "to", required: false, schema: { type: "string", example: "2026-12-07" } },
    ],
    responses: {
      200: {
        description: "Available rooms",
        content: { "application/json": { schema: AvailableRoomSchema.array() } },
      },
      400: { description: "Invalid date or range" },
    },
  });

  const detailOk = {
    description: "Reservation",
    content: { "application/json": { schema: ReservationDetailSchema } },
  };
  const body = (schema: z.ZodTypeAny) => ({
    body: { required: true, content: { "application/json": { schema } } },
  });

  registerPath({
    method: "post",
    path: "/reception/walk-in",
    tags: ["Reception"],
    summary: "Walk-in: create today's reservation already CHECKED_IN",
    description:
      "Creates the reservation (channel WALK_IN, arrival today) and checks it in " +
      "in one transaction: the room becomes OCCUPIED. No payment (phase 2). " +
      "409 `ROOM_TAKEN` / `ROOM_NOT_AVAILABLE`, 422 `RESERVATION_GUESTS_EXCEEDED`.",
    security: bearer,
    request: body(WalkInDto),
    responses: { 201: { ...detailOk, description: "Checked-in reservation" } },
  });

  registerPath({
    method: "get",
    path: "/reception/reservations/{id}/guests",
    tags: ["Reception"],
    summary: "Companions of a reservation",
    security: bearer,
    parameters: [idParam],
    responses: {
      200: {
        description: "Companions",
        content: { "application/json": { schema: z.array(ReservationGuestSchema) } },
      },
    },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations/{id}/guests",
    tags: ["Reception"],
    summary: "Add a companion",
    description:
      "Max companions = adults + children - 1 (422 `RESERVATION_GUESTS_EXCEEDED`); " +
      "409 `RESERVATION_LOCKED` once closed.",
    security: bearer,
    parameters: [idParam],
    request: body(CompanionDto),
    responses: {
      201: {
        description: "Companion",
        content: { "application/json": { schema: ReservationGuestSchema } },
      },
    },
  });

  registerPath({
    method: "delete",
    path: "/reception/reservations/{id}/guests/{guestId}",
    tags: ["Reception"],
    summary: "Remove a companion",
    security: bearer,
    parameters: [
      idParam,
      { in: "path" as const, name: "guestId", required: true, schema: { type: "string" as const } },
    ],
    responses: { 204: { description: "Removed" }, 409: { description: "RESERVATION_LOCKED" } },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations/{id}/no-show",
    tags: ["Reception"],
    summary: "Mark a due reservation as no-show (frees the room)",
    description:
      "409 `RESERVATION_INVALID_STATUS` unless PENDING/CONFIRMED; " +
      "422 `RESERVATION_NOT_DUE` if arrival is after today.",
    security: bearer,
    parameters: [idParam],
    request: body(NoShowDto),
    responses: { 200: detailOk },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations/{id}/move-room",
    tags: ["Reception"],
    summary: "Move the reservation to another room",
    description:
      "Rooms are locked in id order. CHECKED_IN: the new room must be AVAILABLE; " +
      "the old one goes CLEANING with a CHECKOUT task. 409 `ROOM_TAKEN` / " +
      "`ROOM_NOT_AVAILABLE` / `RESERVATION_INVALID_STATUS`, 422 `SAME_ROOM`.",
    security: bearer,
    parameters: [idParam],
    request: body(MoveRoomDto),
    responses: { 200: detailOk },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations/{id}/early-check-in",
    tags: ["Reception"],
    summary: "Toggle the early check-in mark",
    security: bearer,
    parameters: [idParam],
    request: body(EarlyCheckInDto),
    responses: { 200: detailOk, 409: { description: "RESERVATION_INVALID_STATUS" } },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations/{id}/late-checkout",
    tags: ["Reception"],
    summary: "Set or clear the late check-out time (HH:mm)",
    security: bearer,
    parameters: [idParam],
    request: body(LateCheckoutDto),
    responses: { 200: detailOk, 409: { description: "RESERVATION_INVALID_STATUS" } },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations/{id}/pass",
    tags: ["Reception"],
    summary: "Issue (regenerate) the express pass code",
    security: bearer,
    parameters: [idParam],
    responses: {
      200: {
        description: "Pass",
        content: { "application/json": { schema: ReservationPassSchema } },
      },
      409: { description: "RESERVATION_INVALID_STATUS" },
    },
  });

  registerPath({
    method: "get",
    path: "/reception/passes/{code}",
    tags: ["Reception"],
    summary: "Reservation of an express pass",
    description: "404 `PASS_NOT_FOUND`; 410 `PASS_EXPIRED` when not check-in-able today.",
    security: bearer,
    parameters: [
      { in: "path" as const, name: "code", required: true, schema: { type: "string" as const } },
    ],
    responses: { 200: detailOk, 404: { description: "PASS_NOT_FOUND" }, 410: { description: "PASS_EXPIRED" } },
  });

  registerPath({
    method: "get",
    path: "/reception/reservations/{id}/events",
    tags: ["Reception"],
    summary: "Reservation history (newest first)",
    security: bearer,
    parameters: [idParam],
    responses: {
      200: {
        description: "Events",
        content: { "application/json": { schema: z.array(ReservationEventSchema) } },
      },
    },
  });


  const chargeIdParam = { in: "path" as const, name: "chargeId", required: true, schema: { type: "string" as const } };
  const paymentIdParam = { in: "path" as const, name: "paymentId", required: true, schema: { type: "string" as const } };
  const accountResponse = {
    description: "Account of the stay",
    content: { "application/json": { schema: ReservationAccountSchema } },
  };
  const bodyOf = (schema: Parameters<typeof z.array>[0]) => ({
    required: true,
    content: { "application/json": { schema } },
  });

  registerPath({
    method: "get",
    path: "/reception/reservations/{id}/account",
    tags: ["Reception"],
    summary: "Account of the stay: lodging + charges - payments + refunds",
    description:
      "Money is a JSON number rounded to 2 decimals, in the reservation currency. " +
      "`totals.balance` is the single account formula used by every screen.",
    security: bearer,
    parameters: [idParam],
    responses: { 200: accountResponse, 404: { description: "Reservation not found" } },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations/{id}/charges",
    tags: ["Reception"],
    summary: "Add a charge (a DISCOUNT is stored negative; charges are never edited, only voided)",
    security: bearer,
    parameters: [idParam],
    request: { body: bodyOf(ChargeDto) },
    responses: {
      201: accountResponse,
      409: { description: "RESERVATION_LOCKED (cancelled, expired or checked out)" },
      422: { description: "CHARGE_INVALID_AMOUNT" },
    },
  });

  registerPath({
    method: "post",
    path: "/reception/charges/{chargeId}/void",
    tags: ["Reception"],
    summary: "Void a charge with a reason",
    security: bearer,
    parameters: [chargeIdParam],
    request: { body: bodyOf(ChargeVoidDto) },
    responses: {
      200: accountResponse,
      404: { description: "CHARGE_NOT_FOUND" },
      409: { description: "CHARGE_ALREADY_VOIDED / RESERVATION_LOCKED" },
    },
  });

  registerPath({
    method: "post",
    path: "/reception/reservations/{id}/payments",
    tags: ["Reception"],
    summary: "Record a front-desk payment (cash, card terminal or transfer)",
    description:
      "Requires `Idempotency-Key`: a repeated key returns the same account without duplicating. " +
      "Cash, USD or a currency different from the reservation's need the actor's open cash session " +
      "(409 `CASH_SESSION_REQUIRED`); the session exchange rate (MXN per USD) is photographed.",
    security: bearer,
    parameters: [idParam, idempotencyHeader],
    request: { body: bodyOf(PaymentDto) },
    responses: {
      201: accountResponse,
      400: { description: "INVALID_IDEMPOTENCY_KEY" },
      409: { description: "CASH_SESSION_REQUIRED / RESERVATION_LOCKED / IDEMPOTENCY_KEY_REUSED" },
      422: { description: "PAYMENT_INVALID_AMOUNT" },
    },
  });

  registerPath({
    method: "post",
    path: "/reception/payments/{paymentId}/refund",
    tags: ["Reception"],
    summary: "Refund (part of) a payment. Requires `reception.refund`",
    security: bearer,
    parameters: [paymentIdParam, idempotencyHeader],
    request: { body: bodyOf(RefundDto) },
    responses: {
      201: accountResponse,
      400: { description: "INVALID_IDEMPOTENCY_KEY" },
      404: { description: "PAYMENT_NOT_FOUND" },
      409: { description: "CASH_SESSION_REQUIRED / IDEMPOTENCY_KEY_REUSED" },
      422: { description: "REFUND_EXCEEDS_PAYMENT / PAYMENT_INVALID_AMOUNT" },
    },
  });

  registerPath({
    method: "put",
    path: "/reception/reservations/{id}/tax-profile",
    tags: ["Reception"],
    summary: "Create or replace the tax data captured for the reservation (no CFDI stamping)",
    security: bearer,
    parameters: [idParam],
    request: { body: bodyOf(TaxProfileDto) },
    responses: {
      200: { description: "Tax profile", content: { "application/json": { schema: TaxProfileSchema } } },
      404: { description: "Reservation not found" },
      422: { description: "INVALID_RFC" },
    },
  });

  const cashResponse = (status: number) => ({
    [status]: {
      description: "Cash session",
      content: { "application/json": { schema: CashSessionSummarySchema } },
    },
  });

  registerPath({
    method: "get",
    path: "/reception/cash-sessions/current",
    tags: ["Reception"],
    summary: "The actor's open cash session, or null",
    security: bearer,
    responses: {
      200: {
        description: "Cash session or null",
        content: { "application/json": { schema: CashSessionSummarySchema.nullable() } },
      },
    },
  });

  registerPath({
    method: "post",
    path: "/reception/cash-sessions/open",
    tags: ["Reception"],
    summary: "Open the actor's cash session with the day's USD rate",
    security: bearer,
    request: { body: bodyOf(CashOpenDto) },
    responses: {
      ...cashResponse(201),
      409: { description: "CASH_SESSION_ALREADY_OPEN" },
      422: { description: "CASH_INVALID_RATE" },
    },
  });

  registerPath({
    method: "post",
    path: "/reception/cash-sessions/{id}/close",
    tags: ["Reception"],
    summary: "Close a cash session with the counted cash per currency",
    description:
      "Expected = opening + cash payments - cash refunds, per currency. A difference needs " +
      "`differenceReason`. Only the owner (or `reception.refund`) can close it.",
    security: bearer,
    parameters: [idParam],
    request: { body: bodyOf(CashCloseDto) },
    responses: {
      ...cashResponse(200),
      403: { description: "Not the owner and no `reception.refund`" },
      409: { description: "CASH_SESSION_CLOSED" },
      422: { description: "CASH_DIFFERENCE_REASON_REQUIRED" },
    },
  });

  registerPath({
    method: "post",
    path: "/reception/cash-sessions/table",
    tags: ["Reception"],
    summary: "Server-side table of cash sessions",
    description: "Filters: `folio`, `user`, `status`, `openedAt` (range). Sort by folio, user, status, openedAt.",
    security: bearer,
    request: { body: bodyOf(ReservedTableQuerySchema) },
    responses: {
      200: {
        description: "Cash sessions page",
        content: { "application/json": { schema: CashSessionTableResponseSchema } },
      },
    },
  });

  registerPath({
    method: "get",
    path: "/reception/cash-sessions/{id}",
    tags: ["Reception"],
    summary: "Cash session with its movements",
    security: bearer,
    parameters: [idParam],
    responses: { ...cashResponse(200), 404: { description: "CASH_SESSION_NOT_FOUND" } },
  });

  // ── Fase 4: tarifas, paquetes, cupos, políticas, lista de espera ───────────
  const tableBody = { required: true, content: { "application/json": { schema: ReservedTableQuerySchema } } };
  const json = (schema: z.ZodTypeAny, description = "OK") => ({
    description,
    content: { "application/json": { schema } },
  });
  const reg = (
    method: "get" | "post" | "patch" | "put" | "delete",
    path: string,
    summary: string,
    extra: Record<string, unknown> = {}
  ) =>
    registerPath({
      method,
      path: `/reception${path}`,
      tags: ["Reception"],
      summary,
      security: bearer,
      ...extra,
    } as unknown as Parameters<typeof registerPath>[0]);

  reg("get", "/policies", "Cancellation policies (`?all=1` includes inactive)", {
    responses: { 200: json(PolicySchema.array()) },
  });
  reg("post", "/policies", "Create a cancellation policy (reception.rates)", {
    request: body(PolicyCreateDto),
    responses: { 201: json(PolicySchema), 409: { description: "POLICY_NAME_TAKEN" } },
  });
  reg("patch", "/policies/{id}", "Edit / activate a cancellation policy (reception.rates)", {
    parameters: [idParam],
    request: body(PolicyUpdateDto),
    responses: { 200: json(PolicySchema), 404: { description: "CANCELLATION_POLICY_NOT_FOUND" } },
  });
  reg("post", "/rates/table", "Server-side table of rates. Filters: name, roomType (id), active, dates (range overlap)", {
    request: { body: tableBody },
    responses: { 200: json(RateTableResponseSchema) },
  });
  reg("get", "/rates/{id}", "Rate detail", { parameters: [idParam], responses: { 200: json(RateSchema) } });
  reg("post", "/rates", "Create a rate (reception.rates)", {
    request: body(RateCreateDto),
    responses: { 201: json(RateSchema), 422: { description: "RATE_INVALID_RANGE" } },
  });
  reg("patch", "/rates/{id}", "Edit a rate (reception.rates)", {
    parameters: [idParam],
    request: body(RateUpdateDto),
    responses: { 200: json(RateSchema) },
  });
  reg("post", "/packages/table", "Server-side table of packages. Filters: name, roomType (id), active, dates", {
    request: { body: tableBody },
    responses: { 200: json(PackageTableResponseSchema) },
  });
  reg("get", "/packages/{id}", "Package detail", { parameters: [idParam], responses: { 200: json(PackageSchema) } });
  reg("post", "/packages", "Create a package (reception.rates)", {
    request: body(PackageCreateDto),
    responses: { 201: json(PackageSchema) },
  });
  reg("patch", "/packages/{id}", "Edit a package (reception.rates)", {
    parameters: [idParam],
    request: body(PackageUpdateDto),
    responses: { 200: json(PackageSchema) },
  });
  reg("get", "/quotas", "Room type quotas (optional `?roomTypeId`)", {
    responses: { 200: json(QuotaSchema.array()) },
  });
  reg("post", "/quotas", "Create a quota (reception.rates)", {
    request: body(QuotaCreateDto),
    responses: { 201: json(QuotaSchema) },
  });
  reg("patch", "/quotas/{id}", "Edit a quota (reception.rates)", {
    parameters: [idParam],
    request: body(QuotaUpdateDto),
    responses: { 200: json(QuotaSchema) },
  });
  reg("delete", "/quotas/{id}", "Delete a quota (reception.rates)", {
    parameters: [idParam],
    responses: { 204: { description: "Deleted" } },
  });
  reg("get", "/settings", "Reception settings", { responses: { 200: json(SettingsSchema) } });
  reg("put", "/settings", "Update reception settings (reception.rates)", {
    request: body(SettingsDto),
    responses: { 200: json(SettingsSchema) },
  });
  reg("get", "/quote", "Availability by room type + applicable rates and packages", {
    description:
      "Same per-type availability rule as create/hold/confirm. `excludeReservationId` keeps an edited reservation from counting itself.",
    request: { query: QuoteQuerySchema },
    responses: { 200: json(QuoteSchema), 404: { description: "Room type not found" } },
  });
  reg("get", "/reservations/{id}/cancellation-quote", "Penalty and suggested refund if cancelled now", {
    parameters: [idParam],
    responses: { 200: json(CancellationQuoteSchema) },
  });
  reg("post", "/waitlist/table", "Waitlist table. Filters: status, roomType (id), guest, arrivalDate (range)", {
    request: { body: tableBody },
    responses: { 200: json(WaitlistTableResponseSchema) },
  });
  reg("post", "/waitlist", "Add a guest to the waitlist", {
    request: body(WaitlistCreateDto),
    responses: { 201: json(WaitlistSchema) },
  });
  reg("post", "/waitlist/{id}/cancel", "Cancel a waitlist entry", {
    parameters: [idParam],
    responses: { 200: json(WaitlistSchema), 409: { description: "WAITLIST_INVALID_STATUS" } },
  });
  reg("get", "/occupancy-forecast", "Global occupancy forecast (`?days=7`, max 60)", {
    responses: { 200: json(ForecastSchema) },
  });

  // ── Fase 6: cierre del día, reportes e historial del huésped ───────────────
  reg("get", "/business-day", "Current business day and whether it is closed", {
    responses: { 200: json(BusinessDaySchema) },
  });
  reg("get", "/night-audit/precheck", "Close preconditions for a day (blockers, warnings, metrics)", {
    description:
      "Blockers: AUDIT_DATE_IN_FUTURE, AUDIT_ALREADY_CLOSED, AUDIT_PREVIOUS_OPEN, AUDIT_CASH_OPEN, AUDIT_ARRIVALS_PENDING " +
      "(the last one does not block when `markNoShows=true`). Warnings: PENDING_DEPARTURES, BALANCE_DUE.",
    request: { query: PrecheckQuerySchema },
    responses: { 200: json(NightAuditPrecheckSchema) },
  });
  reg("post", "/night-audit/close", "Close the business day (reception.audit)", {
    description:
      "Stores the daily metrics snapshot and locks money writes and reservation transitions " +
      "(409 BUSINESS_DAY_CLOSED) while the current day is closed. 409: AUDIT_CASH_OPEN, AUDIT_ARRIVALS_PENDING, " +
      "AUDIT_PREVIOUS_OPEN, AUDIT_ALREADY_CLOSED. 422: AUDIT_DATE_IN_FUTURE.",
    request: body(NightAuditCloseDto),
    responses: { 200: json(NightAuditDetailSchema) },
  });
  reg("post", "/night-audit/{id}/reopen", "Reopen a closed day with a reason (reception.audit)", {
    parameters: [idParam],
    request: body(NightAuditReopenDto),
    responses: {
      200: json(NightAuditDetailSchema),
      404: { description: "AUDIT_NOT_FOUND" },
      409: { description: "AUDIT_NOT_CLOSED" },
    },
  });
  reg("post", "/night-audit/table", "Night audit history. Filters: folio, status, businessDate (range)", {
    request: { body: tableBody },
    responses: { 200: json(NightAuditTableResponseSchema) },
  });
  reg("get", "/night-audit/{id}", "Night audit detail with metrics and cash sessions of the day", {
    parameters: [idParam],
    responses: { 200: json(NightAuditDetailSchema), 404: { description: "AUDIT_NOT_FOUND" } },
  });
  reg("get", "/reports/kpis", "KPIs for a period (max 366 days; open days are provisional)", {
    request: { query: KpiQuerySchema },
    responses: { 200: json(KpiReportSchema), 422: { description: "REPORT_RANGE_INVALID / REPORT_RANGE_TOO_LARGE" } },
  });
  reg("get", "/guests/history", "Guest history grouped by email, phone or name (`q` >= 3 characters)", {
    request: { query: GuestQuerySchema },
    responses: { 200: json(GuestHistorySchema), 422: { description: "GUEST_SEARCH_TOO_SHORT" } },
  });

  router.use(authenticate);

  router.get(
    "/room-types",
    requiresPermission("reception.view"),
    asyncHandler(controller.roomTypes)
  );
  router.post(
    "/reservations/table",
    requiresPermission("reception.view"),
    asyncHandler(controller.table)
  );
  router.get(
    "/reservations/:id",
    requiresPermission("reception.view"),
    asyncHandler(controller.get)
  );
  router.post(
    "/reservations",
    requiresPermission("reception.manage"),
    asyncHandler(controller.create)
  );
  router.patch(
    "/reservations/:id",
    requiresPermission("reception.manage"),
    asyncHandler(controller.update)
  );
  router.post(
    "/reservations/:id/hold",
    requiresPermission("reception.manage"),
    asyncHandler(controller.hold)
  );
  router.post(
    "/reservations/:id/confirm",
    requiresPermission("reception.manage"),
    asyncHandler(controller.confirm)
  );
  router.post(
    "/reservations/:id/check-in",
    requiresPermission("reception.manage"),
    asyncHandler(controller.checkIn)
  );
  router.post(
    "/reservations/:id/check-out",
    requiresPermission("reception.manage"),
    asyncHandler(controller.checkOut)
  );
  router.post(
    "/reservations/:id/cancel",
    requiresPermission("reception.manage"),
    asyncHandler(controller.cancel)
  );
  router.get(
    "/passes/:code",
    requiresPermission("reception.view"),
    asyncHandler(controller.getPass)
  );
  router.post(
    "/walk-in",
    requiresPermission("reception.manage"),
    asyncHandler(controller.walkIn)
  );
  router.get(
    "/reservations/:id/guests",
    requiresPermission("reception.view"),
    asyncHandler(controller.listGuests)
  );
  router.post(
    "/reservations/:id/guests",
    requiresPermission("reception.manage"),
    asyncHandler(controller.addGuest)
  );
  router.delete(
    "/reservations/:id/guests/:guestId",
    requiresPermission("reception.manage"),
    asyncHandler(controller.removeGuest)
  );
  router.get(
    "/reservations/:id/events",
    requiresPermission("reception.view"),
    asyncHandler(controller.events)
  );
  router.post(
    "/reservations/:id/no-show",
    requiresPermission("reception.manage"),
    asyncHandler(controller.noShow)
  );
  router.post(
    "/reservations/:id/move-room",
    requiresPermission("reception.manage"),
    asyncHandler(controller.moveRoom)
  );
  router.post(
    "/reservations/:id/early-check-in",
    requiresPermission("reception.manage"),
    asyncHandler(controller.earlyCheckIn)
  );
  router.post(
    "/reservations/:id/late-checkout",
    requiresPermission("reception.manage"),
    asyncHandler(controller.lateCheckout)
  );
  router.post(
    "/reservations/:id/pass",
    requiresPermission("reception.manage"),
    asyncHandler(controller.issuePass)
  );
  router.get(
    "/dashboard",
    requiresPermission("reception.view"),
    asyncHandler(controller.dashboard)
  );
  router.get(
    "/rooms/available",
    requiresPermission("reception.view"),
    asyncHandler(controller.availableRooms)
  );

  router.get(
    "/reservations/:id/account",
    requiresPermission("reception.view"),
    asyncHandler(controller.account)
  );
  router.post(
    "/reservations/:id/charges",
    requiresPermission("reception.manage"),
    asyncHandler(controller.addCharge)
  );
  router.post(
    "/charges/:chargeId/void",
    requiresPermission("reception.manage"),
    asyncHandler(controller.voidCharge)
  );
  router.post(
    "/reservations/:id/payments",
    requiresPermission("reception.manage"),
    asyncHandler(controller.recordPayment)
  );
  router.post(
    "/payments/:paymentId/refund",
    requiresPermission("reception.refund"),
    asyncHandler(controller.refund)
  );
  router.put(
    "/reservations/:id/tax-profile",
    requiresPermission("reception.manage"),
    asyncHandler(controller.upsertTaxProfile)
  );
  router.get(
    "/cash-sessions/current",
    requiresPermission("reception.view"),
    asyncHandler(controller.currentCash)
  );
  router.post(
    "/cash-sessions/open",
    requiresPermission("reception.manage"),
    asyncHandler(controller.openCash)
  );
  router.post(
    "/cash-sessions/table",
    requiresPermission("reception.manage"),
    asyncHandler(controller.cashTable)
  );
  router.post(
    "/cash-sessions/:id/close",
    requiresPermission("reception.manage"),
    asyncHandler(controller.closeCash)
  );
  router.get(
    "/cash-sessions/:id",
    requiresPermission("reception.manage"),
    asyncHandler(controller.cashDetail)
  );

  const view = requiresPermission("reception.view");
  const manage = requiresPermission("reception.manage");
  const rates = requiresPermission("reception.rates");
  router.get("/policies", view, asyncHandler(controller.listPolicies));
  router.post("/policies", rates, asyncHandler(controller.createPolicy));
  router.patch("/policies/:id", rates, asyncHandler(controller.updatePolicy));
  router.post("/rates/table", view, asyncHandler(controller.ratesTable));
  router.get("/rates/:id", view, asyncHandler(controller.getRate));
  router.post("/rates", rates, asyncHandler(controller.createRate));
  router.patch("/rates/:id", rates, asyncHandler(controller.updateRate));
  router.post("/packages/table", view, asyncHandler(controller.packagesTable));
  router.get("/packages/:id", view, asyncHandler(controller.getPackage));
  router.post("/packages", rates, asyncHandler(controller.createPackage));
  router.patch("/packages/:id", rates, asyncHandler(controller.updatePackage));
  router.get("/quotas", view, asyncHandler(controller.listQuotas));
  router.post("/quotas", rates, asyncHandler(controller.createQuota));
  router.patch("/quotas/:id", rates, asyncHandler(controller.updateQuota));
  router.delete("/quotas/:id", rates, asyncHandler(controller.deleteQuota));
  router.get("/settings", view, asyncHandler(controller.getSettings));
  router.put("/settings", rates, asyncHandler(controller.updateSettings));
  router.get("/quote", view, asyncHandler(controller.quote));
  router.get("/reservations/:id/cancellation-quote", view, asyncHandler(controller.cancellationQuote));
  router.post("/waitlist/table", view, asyncHandler(controller.waitlistTable));
  router.post("/waitlist", manage, asyncHandler(controller.createWaitlist));
  router.post("/waitlist/:id/cancel", manage, asyncHandler(controller.cancelWaitlist));
  router.get("/occupancy-forecast", view, asyncHandler(controller.occupancyForecast));

  const auditPermission = requiresPermission("reception.audit");
  const reportsPermission = requiresPermission("reception.reports");
  router.get("/business-day", view, asyncHandler(controller.businessDay));
  router.get("/night-audit/precheck", auditPermission, asyncHandler(controller.auditPrecheck));
  router.post("/night-audit/close", auditPermission, asyncHandler(controller.auditClose));
  router.post("/night-audit/table", auditPermission, asyncHandler(controller.auditTable));
  router.post("/night-audit/:id/reopen", auditPermission, asyncHandler(controller.auditReopen));
  router.get("/night-audit/:id", auditPermission, asyncHandler(controller.auditDetail));
  router.get("/reports/kpis", reportsPermission, asyncHandler(controller.kpis));
  router.get("/guests/history", reportsPermission, asyncHandler(controller.guestHistory));

  return router;
};
