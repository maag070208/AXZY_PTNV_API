import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/fixtures";
import { db } from "./support/db";
import { assertSafeDatabase, newRunId } from "./support/env";
import { localDateKey, resolveTimezone } from "@core/utils/timezone";

/**
 * E2E de contrato — módulo de recepción (`/reception`).
 *
 * Cubre 401 sin sesión, 403 sin `reception.view`, alta de reserva (folio `PN-`,
 * total calculado), tabla server-side con filtros por huésped/folio, tablero,
 * habitaciones disponibles, check-in (y 409 ROOM_TAKEN en la misma habitación),
 * check-out (habitación CLEANING) y cancelación de una reserva confirmada.
 *
 * Datos bajo el prefijo `E2E-RECEPCION` y limpieza en `afterAll`. La habitación
 * y el tipo son propios del test: no se tocan las habitaciones reales.
 */
assertSafeDatabase();

const RUN = newRunId();
const PREFIX = `E2E-RECEPCION-${RUN}`;
const GUEST_PREFIX = "E2E-RECEPCION";

const DAY_MS = 86_400_000;
const todayKey = (): string => localDateKey(new Date(), resolveTimezone());
const plusDays = (dateKey: string, days: number): string =>
  new Date(Date.parse(`${dateKey}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);

const reservationIds: string[] = [];
let zoneId: string | null = null;
let roomTypeId: string | null = null;
let roomId: string | null = null;

test.beforeAll(async () => {
  const zone = await db.hotelZone.create({
    data: { name: PREFIX, kind: "FLOOR", active: true },
  });
  zoneId = zone.id;

  const roomType = await db.hotelRoomType.create({
    data: { name: PREFIX, capacity: 4, active: true },
  });
  roomTypeId = roomType.id;

  const room = await db.hotelRoom.create({
    data: {
      zoneId: zone.id,
      typeId: roomType.id,
      number: `${PREFIX}-101`,
      status: "AVAILABLE",
      active: true,
    },
  });
  roomId = room.id;
});

test.afterAll(async () => {
  await db.reservation.deleteMany({
    where: {
      OR: [
        { guestName: { startsWith: GUEST_PREFIX } },
        ...(reservationIds.length ? [{ id: { in: reservationIds } }] : []),
      ],
    },
  });
  if (roomId) await db.hotelRoom.deleteMany({ where: { id: roomId } });
  if (roomTypeId) await db.hotelRoomType.deleteMany({ where: { id: roomTypeId } });
  if (zoneId) await db.hotelZone.deleteMany({ where: { id: zoneId } });
});

const createReservation = async (
  ctx: APIRequestContext,
  guestName: string,
  arrivalDate: string,
  departureDate: string,
  nightlyRate: number
) => {
  const res = await ctx.post("reception/reservations", {
    data: {
      guestName,
      guestEmail: "e2e.recepcion@example.com",
      guestPhone: "555-000-0000",
      adults: 2,
      children: 1,
      arrivalDate,
      departureDate,
      roomTypeId,
      nightlyRate,
      channel: "DIRECT",
      notes: PREFIX,
    },
  });
  return res;
};

test.describe("Recepción — reservas (E2E)", () => {
  test("sin sesión responde 401", async ({ request }) => {
    const res = await request.get("reception/dashboard");
    expect(res.status()).toBe(401);
  });

  test("un usuario sin reception.view responde 403", async ({ ctxEmployee }) => {
    const res = await ctxEmployee.post("reception/reservations/table", { data: {} });
    expect(res.status()).toBe(403);
    expect((await res.json()).code).toBe("INSUFFICIENT_PERMISSIONS");
  });

  test("apartado: bloquea la habitación, confirma y libera al vencer", async ({ ctxAdmin }) => {
    await db.hotelRoom.update({ where: { id: roomId! }, data: { status: "AVAILABLE" } });

    const arrival = plusDays(todayKey(), 10);
    const departure = plusDays(arrival, 2);
    const base = {
      arrivalDate: arrival,
      departureDate: departure,
      nightlyRate: 1000,
      roomId,
      holdMinutes: 15,
    };

    // Apartado: nace PENDING, con vencimiento, y saca la habitación de disponibles.
    const heldRes = await ctxAdmin.post("reception/reservations", {
      data: { ...base, guestName: `${PREFIX} Apartado` },
    });
    expect(heldRes.status()).toBe(201);
    const held = (await heldRes.json()) as Record<string, unknown>;
    reservationIds.push(held.id as string);
    expect(held.status).toBe("PENDING");
    expect(held.holdExpiresAt).toBeTruthy();

    const availableHeld = await ctxAdmin.get(
      `reception/rooms/available?from=${arrival}&to=${departure}`
    );
    expect(((await availableHeld.json()) as Array<{ id: string }>).some((r) => r.id === roomId)).toBe(false);

    // Otra reserva para la misma habitación y fechas: no puede apartarla.
    const clash = await ctxAdmin.post("reception/reservations", {
      data: { ...base, guestName: `${PREFIX} Choque` },
    });
    expect(clash.status()).toBe(409);
    expect((await clash.json()).code).toBe("ROOM_TAKEN");

    // Apartado sin habitación: error de validación explícito.
    const noRoom = await ctxAdmin.post("reception/reservations", {
      data: { guestName: `${PREFIX} Sin cuarto`, arrivalDate: arrival, departureDate: departure, nightlyRate: 900, holdMinutes: 15 },
    });
    expect(noRoom.status()).toBe(422);
    expect((await noRoom.json()).code).toBe("RESERVATION_HOLD_ROOM_REQUIRED");

    // Confirmar (pago aprobado) deja la reserva CONFIRMED y sin vencimiento.
    const confirmed = await ctxAdmin.post(`reception/reservations/${held.id}/confirm`, { data: {} });
    expect(confirmed.status()).toBe(200);
    const confirmedBody = (await confirmed.json()) as Record<string, unknown>;
    expect(confirmedBody.status).toBe("CONFIRMED");
    expect(confirmedBody.holdExpiresAt).toBeNull();

    // Apartado que vence: el barrido lo pasa a EXPIRED y la habitación vuelve.
    const lateArrival = plusDays(arrival, 5);
    const lateRes = await ctxAdmin.post("reception/reservations", {
      data: {
        guestName: `${PREFIX} Vence`,
        arrivalDate: lateArrival,
        departureDate: plusDays(lateArrival, 2),
        nightlyRate: 500,
        roomId,
        holdMinutes: 1,
      },
    });
    expect(lateRes.status()).toBe(201);
    const expiring = (await lateRes.json()) as Record<string, unknown>;
    reservationIds.push(expiring.id as string);

    await db.reservation.update({
      where: { id: expiring.id as string },
      data: { holdExpiresAt: new Date(Date.now() - 60_000) },
    });
    // El barrido corre al leer y está limitado a uno cada 5 s.
    await new Promise((resolve) => setTimeout(resolve, 5_200));

    const availableAfter = await ctxAdmin.get(
      `reception/rooms/available?from=${lateArrival}&to=${plusDays(lateArrival, 2)}`
    );
    expect(((await availableAfter.json()) as Array<{ id: string }>).some((r) => r.id === roomId)).toBe(true);

    const swept = await db.reservation.findUnique({ where: { id: expiring.id as string } });
    expect(swept?.status).toBe("EXPIRED");
  });

  test("reserva: folio PN-, total, tabla, tablero, check-in, check-out y cancelación", async ({
    ctxAdmin,
  }) => {
    const arrival = todayKey();
    const departure = plusDays(arrival, 2);
    const guestName = `${PREFIX} Huésped`;

    // ── Alta ────────────────────────────────────────────────────────────────
    const create = await createReservation(ctxAdmin, guestName, arrival, departure, 1500);
    expect(create.status()).toBe(201);
    const reservation = (await create.json()) as Record<string, unknown>;
    reservationIds.push(reservation.id as string);
    expect(reservation.folio).toMatch(/^PN-\d{5}$/);
    expect(reservation.status).toBe("CONFIRMED");
    expect(reservation.totalAmount).toBe(3000);

    // ── Catálogo de tipos de habitación (mismo permiso de Recepción) ────────
    const typeCatalog = await ctxAdmin.get("reception/room-types");
    expect(typeCatalog.status()).toBe(200);
    const types = (await typeCatalog.json()) as Array<{ id: string; capacity: number }>;
    expect(types.some((type) => type.id === roomTypeId && type.capacity === 4)).toBe(true);

    // ── Tabla: filtro por huésped y por folio ───────────────────────────────
    const byGuest = await ctxAdmin.post("reception/reservations/table", {
      data: { page: 1, limit: 10, filters: { guest: guestName } },
    });
    expect(byGuest.status()).toBe(200);
    const guestPage = (await byGuest.json()) as { data: Array<Record<string, unknown>>; total: number };
    expect(guestPage.data.some((row) => row.folio === reservation.folio)).toBe(true);

    const byFolio = await ctxAdmin.post("reception/reservations/table", {
      data: { page: 1, limit: 10, filters: { folio: reservation.folio } },
    });
    expect(byFolio.status()).toBe(200);
    const folioPage = (await byFolio.json()) as { data: Array<Record<string, unknown>>; total: number };
    expect(folioPage.total).toBeGreaterThanOrEqual(1);
    expect(folioPage.data[0]?.folio).toBe(reservation.folio);

    const invalid = await ctxAdmin.post("reception/reservations/table", {
      data: { page: 1, limit: 10, filters: { status: "NO_EXISTE" } },
    });
    expect(invalid.status()).toBe(400);
    expect((await invalid.json()).code).toBe("INVALID_FILTER");

    // ── Tablero: la cuenta en llegadas ──────────────────────────────────────
    const dashboard = await ctxAdmin.get(`reception/dashboard?date=${arrival}`);
    expect(dashboard.status()).toBe(200);
    const board = (await dashboard.json()) as {
      date: string;
      counts: { arrivals: number };
      arrivals: Array<Record<string, unknown>>;
    };
    expect(board.date).toBe(arrival);
    expect(board.counts.arrivals).toBeGreaterThanOrEqual(1);
    expect(board.arrivals.some((row) => row.folio === reservation.folio)).toBe(true);

    // ── Habitaciones disponibles para el rango ──────────────────────────────
    const available = await ctxAdmin.get(
      `reception/rooms/available?from=${arrival}&to=${departure}`
    );
    expect(available.status()).toBe(200);
    const rooms = (await available.json()) as Array<{ id: string }>;
    expect(rooms.some((room) => room.id === roomId)).toBe(true);

    // ── Check-in: asigna la habitación y la deja OCCUPIED ───────────────────
    const checkIn = await ctxAdmin.post(`reception/reservations/${reservation.id}/check-in`, {
      data: { roomId },
    });
    expect(checkIn.status()).toBe(200);
    const checkedIn = (await checkIn.json()) as Record<string, unknown>;
    expect(checkedIn.status).toBe("CHECKED_IN");
    expect((checkedIn.room as { id: string }).id).toBe(roomId);
    const occupied = await db.hotelRoom.findUnique({ where: { id: roomId! } });
    expect(occupied?.status).toBe("OCCUPIED");

    // La habitación ya no se ofrece como disponible para ese rango.
    const afterCheckIn = await ctxAdmin.get(
      `reception/rooms/available?from=${arrival}&to=${departure}`
    );
    expect(afterCheckIn.status()).toBe(200);
    const stillAvailable = (await afterCheckIn.json()) as Array<{ id: string }>;
    expect(stillAvailable.some((room) => room.id === roomId)).toBe(false);

    // ── Segunda reserva en la misma habitación y fechas: 409 ROOM_TAKEN ─────
    const second = await createReservation(
      ctxAdmin,
      `${PREFIX} Segundo`,
      arrival,
      departure,
      900
    );
    expect(second.status()).toBe(201);
    const secondReservation = (await second.json()) as Record<string, unknown>;
    reservationIds.push(secondReservation.id as string);

    const taken = await ctxAdmin.post(
      `reception/reservations/${secondReservation.id}/check-in`,
      { data: { roomId } }
    );
    expect(taken.status()).toBe(409);
    expect((await taken.json()).code).toBe("ROOM_TAKEN");

    // ── Orden por columnas: habitación (relación) y total ────────────────────
    for (const sort of [
      { key: "room", direction: "asc" as const },
      { key: "totalAmount", direction: "desc" as const },
    ]) {
      const ordered = await ctxAdmin.post("reception/reservations/table", {
        data: { page: 1, limit: 10, sort },
      });
      expect(ordered.status(), `orden por ${sort.key}`).toBe(200);
    }

    // ── Check-out: CHECKED_OUT y habitación CLEANING ────────────────────────
    const checkOut = await ctxAdmin.post(
      `reception/reservations/${reservation.id}/check-out`,
      { data: {} }
    );
    expect(checkOut.status()).toBe(200);
    expect((await checkOut.json()).status).toBe("CHECKED_OUT");
    const cleaning = await db.hotelRoom.findUnique({ where: { id: roomId! } });
    expect(cleaning?.status).toBe("CLEANING");

    // ── Cancelar una reserva CONFIRMED la deja CANCELLED ────────────────────
    const cancel = await ctxAdmin.post(
      `reception/reservations/${secondReservation.id}/cancel`,
      { data: { reason: `${PREFIX} prueba` } }
    );
    expect(cancel.status()).toBe(200);
    const cancelled = (await cancel.json()) as Record<string, unknown>;
    expect(cancelled.status).toBe("CANCELLED");
    expect(cancelled.cancelledAt).not.toBeNull();
    const cancelledDb = await db.reservation.findUnique({
      where: { id: secondReservation.id as string },
    });
    expect(cancelledDb?.status).toBe("CANCELLED");
  });
});
