import { Router } from "express";
import { authenticate, requiresPermission } from "@core/middlewares/auth.middleware";
import { asyncHandler } from "@core/utils/asyncHandler";
import { registerPath, z } from "@core/swagger/registry";
import {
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
import type { ReceptionController } from "../controllers/reception.controller";

const bearer = [{ bearerAuth: [] }];
const idParam = { in: "path" as const, name: "id", required: true, schema: { type: "string" as const } };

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

  return router;
};
