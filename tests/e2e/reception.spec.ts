import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/fixtures";
import { clearReceptionPaymentsE2E, db } from "./support/db";
import { assertSafeDatabase, E2E_PREFIX, newRunId } from "./support/env";
import { endOfLocalDay, localDateKey, resolveTimezone, startOfLocalDay } from "@core/utils/timezone";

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
/** Marca de las cajas de prueba (campo `notes`): la limpieza solo borra las suyas. */
const E2E_NOTE = E2E_PREFIX;

const DAY_MS = 86_400_000;
const todayKey = (): string => localDateKey(new Date(), resolveTimezone());
const plusDays = (dateKey: string, days: number): string =>
  new Date(Date.parse(`${dateKey}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);

const reservationIds: string[] = [];
let zoneId: string | null = null;
let roomTypeId: string | null = null;
/** Tipo con muchas habitaciones: las reservas "sueltas" por tipo (sin habitación) no lo agotan. */
let bulkTypeId: string | null = null;
let roomId: string | null = null;
const extraRoomIds: string[] = [];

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

  const bulk = await db.hotelRoomType.create({
    data: { name: `${PREFIX}-BULK`, capacity: 4, active: true },
  });
  bulkTypeId = bulk.id;
  for (let i = 1; i <= 40; i++) {
    const bulkRoom = await db.hotelRoom.create({
      data: {
        zoneId: zone.id,
        typeId: bulk.id,
        number: `${PREFIX}-B${i}`,
        status: "AVAILABLE",
        active: true,
      },
    });
    extraRoomIds.push(bulkRoom.id);
  }
});

test.afterAll(async () => {
  // Cobros y cajas de prueba primero: la FK de los cobros a la reserva es Restrict.
  await clearReceptionPaymentsE2E();
  if (reservationIds.length) {
    const payments = await db.reservationPayment.findMany({
      where: { reservationId: { in: reservationIds } },
      select: { id: true },
    });
    const paymentIds = payments.map((p) => p.id);
    await db.paymentRefund.deleteMany({ where: { paymentId: { in: paymentIds } } });
    await db.reservationPayment.deleteMany({ where: { id: { in: paymentIds } } });
  }
  await db.reservation.deleteMany({
    where: {
      OR: [
        { guestName: { startsWith: GUEST_PREFIX } },
        ...(reservationIds.length ? [{ id: { in: reservationIds } }] : []),
      ],
    },
  });
  const roomIds = [roomId, ...extraRoomIds].filter((id): id is string => !!id);
  if (roomIds.length) {
    await db.hotelHousekeepingTask.deleteMany({ where: { roomId: { in: roomIds } } });
    await db.hotelRoomStatusChange.deleteMany({ where: { roomId: { in: roomIds } } });
    await db.hotelRoom.deleteMany({ where: { id: { in: roomIds } } });
  }
  await db.hotelRoomType.deleteMany({
    where: { id: { in: [roomTypeId, bulkTypeId].filter((id): id is string => !!id) } },
  });
  if (zoneId) await db.hotelZone.deleteMany({ where: { id: zoneId } });
});

let keySeq = 0;
/** `Idempotency-Key` válido y único por corrida. */
const newKey = (label: string): string => `e2e-${RUN}-${label}-${++keySeq}`;

/** Salda la cuenta por transferencia en MXN (no exige caja) para poder hacer check-out. */
const settle = async (ctx: APIRequestContext, reservationId: string): Promise<void> => {
  const account = (await (await ctx.get(`reception/reservations/${reservationId}/account`)).json()) as {
    totals: { balance: number };
  };
  if (account.totals.balance <= 0) return;
  const paid = await ctx.post(`reception/reservations/${reservationId}/payments`, {
    headers: { "Idempotency-Key": newKey("settle") },
    data: { method: "TRANSFER", amount: account.totals.balance, currency: "MXN", reference: "E2E" },
  });
  expect(paid.status()).toBe(201);
};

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
      roomTypeId: bulkTypeId,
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
    await settle(ctxAdmin, (reservation as { id: string }).id);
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

test.describe("Recepción — mostrador fase 1 (E2E)", () => {
  /** Habitación extra AVAILABLE del mismo tipo/zona (se limpia en afterAll). */
  const makeRoom = async (suffix: string): Promise<string> => {
    const room = await db.hotelRoom.create({
      data: {
        zoneId: zoneId!,
        typeId: roomTypeId!,
        number: `${PREFIX}-${suffix}`,
        status: "AVAILABLE",
        active: true,
      },
    });
    extraRoomIds.push(room.id);
    return room.id;
  };

  const events = async (ctx: APIRequestContext, id: string): Promise<string[]> => {
    const res = await ctx.get(`reception/reservations/${id}/events`);
    expect(res.status()).toBe(200);
    return ((await res.json()) as Array<{ type: string }>).map((e) => e.type);
  };

  test("walk-in: nace CHECKED_IN, ocupa la habitación y registra historial", async ({ ctxAdmin }) => {
    const walkRoom = await makeRoom("W1");
    const res = await ctxAdmin.post("reception/walk-in", {
      data: {
        guestName: `${GUEST_PREFIX} Walkin ${RUN}`,
        adults: 2,
        children: 0,
        departureDate: plusDays(todayKey(), 1),
        roomId: walkRoom,
        nightlyRate: 800,
        notes: PREFIX,
        companions: [{ fullName: `${GUEST_PREFIX} Acompanante` }],
      },
    });
    expect(res.status()).toBe(201);
    const walkIn = (await res.json()) as { id: string; status: string; channel: string; guests: unknown[] };
    reservationIds.push(walkIn.id);
    expect(walkIn.status).toBe("CHECKED_IN");
    expect(walkIn.channel).toBe("WALK_IN");
    expect(walkIn.guests).toHaveLength(1);
    expect((await db.hotelRoom.findUnique({ where: { id: walkRoom } }))?.status).toBe("OCCUPIED");
    expect(await events(ctxAdmin, walkIn.id)).toEqual(expect.arrayContaining(["CREATED", "CHECKED_IN"]));

    // La misma habitación ya no admite otro walk-in.
    const again = await ctxAdmin.post("reception/walk-in", {
      data: {
        guestName: `${GUEST_PREFIX} Otro ${RUN}`,
        adults: 1,
        children: 0,
        departureDate: plusDays(todayKey(), 1),
        roomId: walkRoom,
        nightlyRate: 800,
        notes: PREFIX,
      },
    });
    expect(again.status()).toBe(409);

    // Dashboard: habitaciones con huésped y contadores nuevos.
    const dash = (await (await ctxAdmin.get("reception/dashboard")).json()) as {
      counts: { cleaningRooms: number; readyRooms: number };
      rooms: Array<{ id: string; reservation: { id: string } | null }>;
    };
    expect(typeof dash.counts.cleaningRooms).toBe("number");
    expect(typeof dash.counts.readyRooms).toBe("number");
    expect(dash.rooms.find((r) => r.id === walkRoom)?.reservation?.id).toBe(walkIn.id);
  });

  test("acompañantes: respeta el máximo adultos + niños - 1", async ({ ctxAdmin }) => {
    const created = await createReservation(
      ctxAdmin,
      `${GUEST_PREFIX} Huespedes ${RUN}`,
      plusDays(todayKey(), 30),
      plusDays(todayKey(), 31),
      500
    );
    const reservation = (await created.json()) as { id: string; passCode: string };
    reservationIds.push(reservation.id);
    expect(reservation.passCode).toMatch(/^\d{6}$/);

    // adults 2 + children 1 → 2 acompañantes como máximo.
    for (const name of ["Uno", "Dos"]) {
      const ok = await ctxAdmin.post(`reception/reservations/${reservation.id}/guests`, {
        data: { fullName: `${GUEST_PREFIX} ${name}` },
      });
      expect(ok.status()).toBe(201);
    }
    const over = await ctxAdmin.post(`reception/reservations/${reservation.id}/guests`, {
      data: { fullName: `${GUEST_PREFIX} Tres` },
    });
    expect(over.status()).toBe(422);
    expect((await over.json()).code).toBe("RESERVATION_GUESTS_EXCEEDED");

    const list = (await (await ctxAdmin.get(`reception/reservations/${reservation.id}/guests`)).json()) as Array<{ id: string }>;
    expect(list).toHaveLength(2);
    const del = await ctxAdmin.delete(`reception/reservations/${reservation.id}/guests/${list[0].id}`);
    expect(del.status()).toBe(204);
    expect(await events(ctxAdmin, reservation.id)).toEqual(
      expect.arrayContaining(["GUEST_ADDED", "GUEST_REMOVED"])
    );
  });

  test("no-show: solo si ya debía llegar y libera la habitación", async ({ ctxAdmin }) => {
    const noShowRoom = await makeRoom("N1");
    const future = (await (await ctxAdmin.post("reception/reservations", {
      data: {
        guestName: `${GUEST_PREFIX} Futuro ${RUN}`,
        arrivalDate: plusDays(todayKey(), 40),
        departureDate: plusDays(todayKey(), 41),
        roomId: noShowRoom,
        nightlyRate: 500,
        notes: PREFIX,
      },
    })).json()) as { id: string };
    reservationIds.push(future.id);
    const notDue = await ctxAdmin.post(`reception/reservations/${future.id}/no-show`, { data: {} });
    expect(notDue.status()).toBe(422);
    expect((await notDue.json()).code).toBe("RESERVATION_NOT_DUE");

    // Llegada hoy: se puede marcar y la habitación queda libre para otra reserva.
    const today = todayKey();
    const due = (await (await ctxAdmin.post("reception/reservations", {
      data: {
        guestName: `${GUEST_PREFIX} Hoy ${RUN}`,
        arrivalDate: today,
        departureDate: plusDays(today, 1),
        roomId: noShowRoom,
        nightlyRate: 500,
        notes: PREFIX,
      },
    })).json()) as { id: string };
    reservationIds.push(due.id);
    const res = await ctxAdmin.post(`reception/reservations/${due.id}/no-show`, {
      data: { reason: "No llegó" },
    });
    expect(res.status()).toBe(200);
    const marked = (await res.json()) as { status: string; noShowReason: string };
    expect(marked.status).toBe("NO_SHOW");
    expect(marked.noShowReason).toBe("No llegó");

    const reuse = await ctxAdmin.post("reception/reservations", {
      data: {
        guestName: `${GUEST_PREFIX} Reuso ${RUN}`,
        arrivalDate: today,
        departureDate: plusDays(today, 1),
        roomId: noShowRoom,
        nightlyRate: 500,
        notes: PREFIX,
      },
    });
    expect(reuse.status()).toBe(201);
    reservationIds.push(((await reuse.json()) as { id: string }).id);

    const again = await ctxAdmin.post(`reception/reservations/${due.id}/no-show`, { data: {} });
    expect(again.status()).toBe(409);
    expect((await again.json()).code).toBe("RESERVATION_INVALID_STATUS");
  });

  test("move-room: con huésped dentro, ensucia la vieja y ocupa la nueva", async ({ ctxAdmin }) => {
    const from = await makeRoom("M1");
    const to = await makeRoom("M2");
    const walk = (await (await ctxAdmin.post("reception/walk-in", {
      data: {
        guestName: `${GUEST_PREFIX} Mudanza ${RUN}`,
        adults: 1,
        children: 0,
        departureDate: plusDays(todayKey(), 2),
        roomId: from,
        nightlyRate: 700,
        notes: PREFIX,
      },
    })).json()) as { id: string };
    reservationIds.push(walk.id);

    const same = await ctxAdmin.post(`reception/reservations/${walk.id}/move-room`, { data: { roomId: from } });
    expect(same.status()).toBe(422);
    expect((await same.json()).code).toBe("SAME_ROOM");

    const moved = await ctxAdmin.post(`reception/reservations/${walk.id}/move-room`, {
      data: { roomId: to, reason: "Aire acondicionado" },
    });
    expect(moved.status()).toBe(200);
    expect(((await moved.json()) as { room: { id: string } }).room.id).toBe(to);
    expect((await db.hotelRoom.findUnique({ where: { id: from } }))?.status).toBe("CLEANING");
    expect((await db.hotelRoom.findUnique({ where: { id: to } }))?.status).toBe("OCCUPIED");
    const task = await db.hotelHousekeepingTask.findFirst({ where: { roomId: from, cleaningType: "CHECKOUT" } });
    expect(task?.status).toBe("PENDING");
    expect(await events(ctxAdmin, walk.id)).toContain("ROOM_MOVED");
  });

  test("marcas, pase exprés y check-out con tarea de limpieza", async ({ ctxAdmin }) => {
    const passRoom = await makeRoom("P1");
    const today = todayKey();
    const created = await ctxAdmin.post("reception/reservations", {
      data: {
        guestName: `${GUEST_PREFIX} Pase ${RUN}`,
        arrivalDate: today,
        departureDate: plusDays(today, 1),
        roomTypeId,
        nightlyRate: 600,
        notes: PREFIX,
      },
    });
    const reservation = (await created.json()) as { id: string; passCode: string; folio: string };
    reservationIds.push(reservation.id);

    // Marcas.
    const early = await ctxAdmin.post(`reception/reservations/${reservation.id}/early-check-in`, {
      data: { enabled: true },
    });
    expect(((await early.json()) as { earlyCheckIn: boolean }).earlyCheckIn).toBe(true);
    const late = await ctxAdmin.post(`reception/reservations/${reservation.id}/late-checkout`, {
      data: { time: "14:30" },
    });
    expect(((await late.json()) as { lateCheckOutTime: string }).lateCheckOutTime).toBe("14:30");
    const badTime = await ctxAdmin.post(`reception/reservations/${reservation.id}/late-checkout`, {
      data: { time: "25:99" },
    });
    expect(badTime.status()).toBeGreaterThanOrEqual(400);

    // Pase válido hoy; regenerar invalida el anterior.
    const valid = await ctxAdmin.get(`reception/passes/${reservation.passCode}`);
    expect(valid.status()).toBe(200);
    const regen = await ctxAdmin.post(`reception/reservations/${reservation.id}/pass`);
    expect(regen.status()).toBe(200);
    const pass = (await regen.json()) as { code: string; folio: string };
    expect(pass.folio).toBe(reservation.folio);
    if (pass.code !== reservation.passCode) {
      expect((await ctxAdmin.get(`reception/passes/${reservation.passCode}`)).status()).toBe(404);
    }
    expect((await ctxAdmin.get("reception/passes/abc")).status()).toBe(404);

    // Un pase de una reserva futura existe pero está vencido para hoy: 410.
    const futureRes = (await (await createReservation(
      ctxAdmin,
      `${GUEST_PREFIX} PaseFuturo ${RUN}`,
      plusDays(today, 20),
      plusDays(today, 21),
      500
    )).json()) as { id: string; passCode: string };
    reservationIds.push(futureRes.id);
    expect((await ctxAdmin.get(`reception/passes/${futureRes.passCode}`)).status()).toBe(410);

    // Check-in y check-out: la tarea CHECKOUT nace en el mismo flujo.
    const checkIn = await ctxAdmin.post(`reception/reservations/${reservation.id}/check-in`, {
      data: { roomId: passRoom },
    });
    expect(checkIn.status()).toBe(200);
    await settle(ctxAdmin, reservation.id);
    const checkOut = await ctxAdmin.post(`reception/reservations/${reservation.id}/check-out`, { data: {} });
    expect(checkOut.status()).toBe(200);
    const task = await db.hotelHousekeepingTask.findFirst({
      where: { roomId: passRoom, cleaningType: "CHECKOUT", status: "PENDING" },
    });
    expect(task).not.toBeNull();

    const types = await events(ctxAdmin, reservation.id);
    expect(types).toEqual(
      expect.arrayContaining(["CREATED", "EARLY_CHECK_IN", "LATE_CHECK_OUT", "PASS_ISSUED", "CHECKED_IN", "CHECKED_OUT"])
    );
    // Más reciente primero.
    expect(types[0]).toBe("CHECKED_OUT");
  });
});

test.describe("Recepción — cobros, caja y cuenta fase 2 (E2E)", () => {
  // Las pruebas de caja comparten la caja del gerente: van en orden.
  test.describe.configure({ mode: "serial" });

  const makeRoom = async (suffix: string): Promise<string> => {
    const room = await db.hotelRoom.create({
      data: {
        zoneId: zoneId!,
        typeId: roomTypeId!,
        number: `${PREFIX}-${suffix}`,
        status: "AVAILABLE",
        active: true,
      },
    });
    extraRoomIds.push(room.id);
    return room.id;
  };

  type Account = {
    currency: string;
    lodging: number;
    charges: Array<{ id: string; amount: number; voidedAt: string | null }>;
    payments: Array<{
      id: string;
      folio: string;
      method: string;
      appliedAmount: number;
      exchangeRate: number;
      refunds: Array<{ appliedAmount: number }>;
    }>;
    totals: { charges: number; paid: number; refunded: number; balance: number };
    taxProfile: { rfc: string } | null;
  };

  const account = async (ctx: APIRequestContext, id: string): Promise<Account> =>
    (await (await ctx.get(`reception/reservations/${id}/account`)).json()) as Account;

  /** Reserva de 1 noche a 1000 MXN para hoy (total 1000). */
  const newReservation = async (ctx: APIRequestContext, label: string) => {
    const today = todayKey();
    const res = await createReservation(
      ctx,
      `${GUEST_PREFIX} ${label} ${RUN}`,
      today,
      plusDays(today, 1),
      1000
    );
    expect(res.status()).toBe(201);
    const body = (await res.json()) as { id: string; currency: string; balance: number };
    reservationIds.push(body.id);
    return body;
  };

  let sessionId: string | null = null;
  let foreignSession = false;
  let cashReservationId = "";
  let cashPaymentId = "";

  test("cobro: Idempotency-Key obligatorio, monto > 0 e idempotencia", async ({
    ctxManager,
    ctxAdmin,
    ctxEmployee,
  }) => {
    const reservation = await newReservation(ctxManager, "Cobro");
    expect(reservation.currency).toBe("MXN");
    expect(reservation.balance).toBe(1000);

    const path = `reception/reservations/${reservation.id}/payments`;
    const body = { method: "TRANSFER", amount: 300, currency: "MXN", reference: "SPEI-1" };

    const noKey = await ctxManager.post(path, { data: body });
    expect(noKey.status()).toBe(400);
    expect((await noKey.json()).code).toBe("INVALID_IDEMPOTENCY_KEY");

    const zero = await ctxManager.post(path, {
      headers: { "Idempotency-Key": newKey("zero") },
      data: { ...body, amount: 0 },
    });
    expect(zero.status()).toBe(422);
    expect((await zero.json()).code).toBe("PAYMENT_INVALID_AMOUNT");

    expect(
      (await ctxEmployee.post(path, { headers: { "Idempotency-Key": newKey("emp") }, data: body })).status()
    ).toBe(403);

    const key = newKey("idem");
    const first = await ctxManager.post(path, { headers: { "Idempotency-Key": key }, data: body });
    expect(first.status()).toBe(201);
    const again = await ctxManager.post(path, { headers: { "Idempotency-Key": key }, data: body });
    expect(again.status()).toBe(201);
    const result = (await again.json()) as Account;
    expect(result.payments).toHaveLength(1);
    expect(result.totals.paid).toBe(300);
    expect(result.totals.balance).toBe(700);
    expect(result.payments[0].folio).toMatch(/^PG-\d{6}$/);

    // La misma persona repitiendo la clave no duplica; otra persona no puede reutilizarla.
    expect(await db.reservationPayment.count({ where: { reservationId: reservation.id } })).toBe(1);
    const reused = await ctxAdmin.post(path, { headers: { "Idempotency-Key": key }, data: body });
    expect(reused.status()).toBe(409);
    expect((await reused.json()).code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  test("efectivo y dólares sin caja abierta: 409 CASH_SESSION_REQUIRED", async ({ ctxManager }) => {
    const current = await ctxManager.get("reception/cash-sessions/current");
    const open = (await current.json()) as { notes: string | null } | null;
    foreignSession = !!open && !(open.notes ?? "").startsWith(E2E_NOTE);
    test.skip(foreignSession, "El gerente de la suite ya tiene una caja real abierta");

    const reservation = await newReservation(ctxManager, "SinCaja");
    cashReservationId = reservation.id;
    const path = `reception/reservations/${reservation.id}/payments`;
    for (const data of [
      { method: "CASH", amount: 100, currency: "MXN" },
      { method: "TRANSFER", amount: 10, currency: "USD" },
    ]) {
      const res = await ctxManager.post(path, { headers: { "Idempotency-Key": newKey("nocash") }, data });
      expect(res.status()).toBe(409);
      expect((await res.json()).code).toBe("CASH_SESSION_REQUIRED");
    }
  });

  test("caja: abrir, no abrir dos veces, cobrar en efectivo MXN y USD convertido", async ({ ctxManager }) => {
    test.skip(foreignSession, "El gerente de la suite ya tiene una caja real abierta");

    const bad = await ctxManager.post("reception/cash-sessions/open", { data: { usdRate: 0 } });
    expect(bad.status()).toBe(422);

    const opened = await ctxManager.post("reception/cash-sessions/open", {
      data: { usdRate: 18.5, openingMxn: 100, notes: `${E2E_NOTE} ${RUN}` },
    });
    expect(opened.status()).toBe(201);
    const session = (await opened.json()) as { id: string; folio: string; status: string };
    sessionId = session.id;
    expect(session.folio).toMatch(/^CJ-\d{6}$/);
    expect(session.status).toBe("OPEN");

    const twice = await ctxManager.post("reception/cash-sessions/open", { data: { usdRate: 18.5 } });
    expect(twice.status()).toBe(409);
    expect((await twice.json()).code).toBe("CASH_SESSION_ALREADY_OPEN");

    const current = (await (await ctxManager.get("reception/cash-sessions/current")).json()) as { id: string };
    expect(current.id).toBe(sessionId);

    const path = `reception/reservations/${cashReservationId}/payments`;
    const cash = await ctxManager.post(path, {
      headers: { "Idempotency-Key": newKey("cash") },
      data: { method: "CASH", amount: 400, currency: "MXN" },
    });
    expect(cash.status()).toBe(201);
    // 20 USD a 18.5 = 370 MXN abonados a la cuenta (la reserva es MXN).
    const usd = await ctxManager.post(path, {
      headers: { "Idempotency-Key": newKey("usd") },
      data: { method: "CASH", amount: 20, currency: "USD" },
    });
    expect(usd.status()).toBe(201);
    const acc = (await usd.json()) as Account;
    expect(acc.totals.paid).toBe(770);
    expect(acc.totals.balance).toBe(230);
    const usdPayment = acc.payments.find((p) => p.appliedAmount === 370)!;
    expect(usdPayment.exchangeRate).toBe(18.5);
    cashPaymentId = acc.payments.find((p) => p.appliedAmount === 400)!.id;
  });

  test("reembolso: tope por pago, permiso reception.refund y efecto en el saldo", async ({
    ctxManager,
    ctxEmployee,
  }) => {
    test.skip(foreignSession, "El gerente de la suite ya tiene una caja real abierta");
    const path = `reception/payments/${cashPaymentId}/refund`;
    const data = { method: "CASH", amount: 100, currency: "MXN", reason: "E2E ajuste" };

    expect((await ctxEmployee.post(path, { headers: { "Idempotency-Key": newKey("r0") }, data })).status()).toBe(403);

    const over = await ctxManager.post(path, {
      headers: { "Idempotency-Key": newKey("r1") },
      data: { ...data, amount: 400.01 },
    });
    expect(over.status()).toBe(422);
    expect((await over.json()).code).toBe("REFUND_EXCEEDS_PAYMENT");

    const key = newKey("r2");
    const ok = await ctxManager.post(path, { headers: { "Idempotency-Key": key }, data });
    expect(ok.status()).toBe(201);
    const replay = await ctxManager.post(path, { headers: { "Idempotency-Key": key }, data });
    expect(replay.status()).toBe(201);
    const acc = await account(ctxManager, cashReservationId);
    expect(acc.totals.refunded).toBe(100);
    expect(acc.totals.balance).toBe(330);
    expect(acc.payments.find((p) => p.id === cashPaymentId)!.refunds).toHaveLength(1);
  });

  test("cargos: sumar, descuento en negativo, anular y no anular dos veces", async ({ ctxManager }) => {
    const reservation = await newReservation(ctxManager, "Cargos");
    const path = `reception/reservations/${reservation.id}/charges`;

    const added = await ctxManager.post(path, {
      data: { type: "MINIBAR", description: "Minibar", quantity: 2, unitAmount: 50 },
    });
    expect(added.status()).toBe(201);
    let acc = (await added.json()) as Account;
    expect(acc.totals.charges).toBe(100);
    expect(acc.totals.balance).toBe(1100);

    const discount = await ctxManager.post(path, {
      data: { type: "DISCOUNT", description: "Cortesía", unitAmount: 30 },
    });
    acc = (await discount.json()) as Account;
    expect(acc.charges.find((c) => c.amount < 0)?.amount).toBe(-30);
    expect(acc.totals.balance).toBe(1070);

    const invalid = await ctxManager.post(path, { data: { type: "EXTRA", description: "x", unitAmount: -5 } });
    expect(invalid.status()).toBe(422);

    const chargeId = acc.charges.find((c) => c.amount === 100)!.id;
    const voided = await ctxManager.post(`reception/charges/${chargeId}/void`, { data: { reason: "E2E error" } });
    expect(voided.status()).toBe(200);
    expect(((await voided.json()) as Account).totals.balance).toBe(970);
    const twice = await ctxManager.post(`reception/charges/${chargeId}/void`, { data: { reason: "otra vez" } });
    expect(twice.status()).toBe(409);
    expect((await twice.json()).code).toBe("CHARGE_ALREADY_VOIDED");
  });

  test("datos fiscales: RFC inválido 422 y alta/edición válida", async ({ ctxManager }) => {
    const reservation = await newReservation(ctxManager, "Fiscal");
    const path = `reception/reservations/${reservation.id}/tax-profile`;
    const profile = {
      rfc: "XAXX010101000",
      legalName: "E2E Cliente SA de CV",
      taxRegime: "601",
      cfdiUse: "G03",
      zipCode: "77500",
    };
    const bad = await ctxManager.put(path, { data: { ...profile, rfc: "NOPE" } });
    expect(bad.status()).toBe(422);
    expect((await bad.json()).code).toBe("INVALID_RFC");

    expect((await ctxManager.put(path, { data: { ...profile, rfc: "xaxx 010101 000" } })).status()).toBe(200);
    const edited = await ctxManager.put(path, { data: { ...profile, legalName: "E2E Cliente 2" } });
    expect(edited.status()).toBe(200);
    expect(((await edited.json()) as { legalName: string }).legalName).toBe("E2E Cliente 2");
    expect((await account(ctxManager, reservation.id)).taxProfile?.rfc).toBe("XAXX010101000");
  });

  test("check-out con saldo: 409 RESERVATION_BALANCE_DUE; saldado, procede", async ({ ctxManager }) => {
    const room = await makeRoom("F2");
    const walk = await ctxManager.post("reception/walk-in", {
      headers: { "Idempotency-Key": newKey("walk") },
      data: {
        guestName: `${GUEST_PREFIX} WalkPago ${RUN}`,
        adults: 1,
        children: 0,
        departureDate: plusDays(todayKey(), 1),
        roomId: room,
        nightlyRate: 800,
        notes: PREFIX,
        payment: { method: "TRANSFER", amount: 300, currency: "MXN", reference: "E2E" },
      },
    });
    expect(walk.status()).toBe(201);
    const stay = (await walk.json()) as { id: string; balance: number };
    reservationIds.push(stay.id);
    expect(stay.balance).toBe(500);

    const blocked = await ctxManager.post(`reception/reservations/${stay.id}/check-out`, { data: {} });
    expect(blocked.status()).toBe(409);
    const blockedBody = (await blocked.json()) as { code: string; details?: { balance: number } };
    expect(blockedBody.code).toBe("RESERVATION_BALANCE_DUE");
    expect(blockedBody.details?.balance).toBe(500);

    await settle(ctxManager, stay.id);
    const done = await ctxManager.post(`reception/reservations/${stay.id}/check-out`, { data: {} });
    expect(done.status()).toBe(200);
  });

  test("early check-in con cargo opcional crea el cargo en la misma operación", async ({ ctxManager }) => {
    const reservation = await newReservation(ctxManager, "Early");
    const res = await ctxManager.post(`reception/reservations/${reservation.id}/early-check-in`, {
      data: { enabled: true, chargeAmount: 250 },
    });
    expect(res.status()).toBe(200);
    const acc = await account(ctxManager, reservation.id);
    expect(acc.totals.charges).toBe(250);
    expect(acc.totals.balance).toBe(1250);
  });

  test("cierre de caja: diferencia exige motivo, esperado solo de efectivo y caja cerrada", async ({
    ctxManager,
  }) => {
    test.skip(foreignSession, "El gerente de la suite ya tiene una caja real abierta");
    const path = `reception/cash-sessions/${sessionId}/close`;

    // Esperado MXN = 100 (fondo) + 400 (efectivo) - 100 (reembolso) = 400; USD = 20.
    const noReason = await ctxManager.post(path, { data: { countedMxn: 0, countedUsd: 20 } });
    expect(noReason.status()).toBe(422);
    expect((await noReason.json()).code).toBe("CASH_DIFFERENCE_REASON_REQUIRED");

    const detail = (await (await ctxManager.get(`reception/cash-sessions/${sessionId}`)).json()) as {
      expectedMxn: number;
      expectedUsd: number;
      movements: { method: string }[];
    };
    expect(detail.expectedMxn).toBe(400);
    expect(detail.expectedUsd).toBe(20);
    // Las transferencias del walk-in también se ligan a la caja abierta; el efectivo son 3 movimientos.
    expect(detail.movements.filter((m) => m.method === "CASH")).toHaveLength(3);

    const closed = await ctxManager.post(path, {
      data: { countedMxn: 390, countedUsd: 20, differenceReason: "E2E faltante" },
    });
    expect(closed.status()).toBe(200);
    const summary = (await closed.json()) as { status: string; differenceMxn: number; differenceUsd: number };
    expect(summary.status).toBe("CLOSED");
    expect(summary.differenceMxn).toBe(-10);
    expect(summary.differenceUsd).toBe(0);

    const again = await ctxManager.post(path, { data: { countedMxn: 390, countedUsd: 20, differenceReason: "x" } });
    expect(again.status()).toBe(409);
    expect((await again.json()).code).toBe("CASH_SESSION_CLOSED");

    // Caja cerrada: el efectivo vuelve a exigir abrir una.
    const after = await ctxManager.post(`reception/reservations/${cashReservationId}/payments`, {
      headers: { "Idempotency-Key": newKey("after") },
      data: { method: "CASH", amount: 10, currency: "MXN" },
    });
    expect(after.status()).toBe(409);

    const table = await ctxManager.post("reception/cash-sessions/table", {
      data: { page: 1, limit: 10, filters: { status: "CLOSED" }, sort: { key: "openedAt", direction: "desc" } },
    });
    expect(table.status()).toBe(200);
    const page = (await table.json()) as { data: Array<{ id: string }>; total: number };
    expect(page.data.some((row) => row.id === sessionId)).toBe(true);
  });
});

test.describe("Recepción — tarifas, cupos, políticas y lista de espera fase 4 (E2E)", () => {
  test.describe.configure({ mode: "serial" });

  let f4TypeId = "";
  let waitTypeId = "";
  let waitRoomId = "";
  const f4RoomIds: string[] = [];
  const typeIds = (): string[] => [f4TypeId, waitTypeId].filter(Boolean);

  /** Próximo viernes a >= 60 días (las noches de viernes y sábado usan la tarifa de fin de semana). */
  const nextFriday = (): string => {
    let key = plusDays(todayKey(), 60);
    while (new Date(`${key}T00:00:00.000Z`).getUTCDay() !== 5) key = plusDays(key, 1);
    return key;
  };

  const makeRate = async (
    ctx: APIRequestContext,
    data: Record<string, unknown>
  ): Promise<{ id: string }> => {
    const res = await ctx.post("reception/rates", {
      data: {
        name: `${PREFIX} Tarifa`,
        roomTypeId: f4TypeId,
        currency: "MXN",
        nightlyRate: 1000,
        startDate: plusDays(todayKey(), -1),
        endDate: plusDays(todayKey(), 400),
        ...data,
      },
    });
    expect(res.status()).toBe(201);
    return (await res.json()) as { id: string };
  };

  const makePolicy = async (ctx: APIRequestContext, data: Record<string, unknown>) => {
    const res = await ctx.post("reception/policies", {
      data: { name: `${PREFIX} Politica ${++keySeq}`, ...data },
    });
    expect(res.status()).toBe(201);
    return (await res.json()) as { id: string };
  };

  const book = async (ctx: APIRequestContext, label: string, data: Record<string, unknown>) => {
    const res = await ctx.post("reception/reservations", {
      data: {
        guestName: `${GUEST_PREFIX} ${label} ${RUN}`,
        adults: 2,
        roomTypeId: f4TypeId,
        notes: PREFIX,
        ...data,
      },
    });
    if (res.status() === 201) reservationIds.push(((await res.json()) as { id: string }).id);
    return res;
  };

  test.beforeAll(async () => {
    const mk = async (name: string, rooms: number): Promise<{ id: string; roomIds: string[] }> => {
      const type = await db.hotelRoomType.create({ data: { name, capacity: 4, active: true } });
      const ids: string[] = [];
      for (let i = 1; i <= rooms; i++) {
        const room = await db.hotelRoom.create({
          data: {
            zoneId: zoneId!,
            typeId: type.id,
            number: `${name}-${i}`,
            status: "AVAILABLE",
            active: true,
          },
        });
        ids.push(room.id);
      }
      return { id: type.id, roomIds: ids };
    };
    const f4 = await mk(`${PREFIX}-F4`, 6);
    f4TypeId = f4.id;
    f4RoomIds.push(...f4.roomIds);
    const wait = await mk(`${PREFIX}-W`, 1);
    waitTypeId = wait.id;
    waitRoomId = wait.roomIds[0];
  });

  test.afterAll(async () => {
    await db.waitlistEntry.deleteMany({ where: { roomTypeId: { in: typeIds() } } });
    // Los pagos no se borran en cascada (dinero): primero reembolsos y pagos de esas reservas.
    const byType = { reservation: { roomTypeId: { in: typeIds() } } };
    await db.paymentRefund.deleteMany({ where: { payment: byType } });
    await db.reservationPayment.deleteMany({ where: byType });
    await db.reservation.deleteMany({ where: { roomTypeId: { in: typeIds() } } });
    await db.rate.deleteMany({ where: { roomTypeId: { in: typeIds() } } });
    await db.package.deleteMany({ where: { roomTypeId: { in: typeIds() } } });
    await db.roomTypeQuota.deleteMany({ where: { roomTypeId: { in: typeIds() } } });
    await db.cancellationPolicy.deleteMany({ where: { name: { startsWith: PREFIX } } });
    await db.notification.deleteMany({ where: { type: "RECEPTION_WAITLIST", title: { contains: PREFIX } } });
    await db.hotelRoom.deleteMany({ where: { id: { in: [...f4RoomIds, waitRoomId].filter(Boolean) } } });
    await db.hotelRoomType.deleteMany({ where: { id: { in: typeIds() } } });
  });

  test("políticas: permiso, validación 0..100, nombre único y desactivar", async ({ ctxAdmin, ctxEmployee }) => {
    const denied = await ctxEmployee.post("reception/policies", { data: { name: `${PREFIX} X` } });
    expect(denied.status()).toBe(403);

    const invalid = await ctxAdmin.post("reception/policies", {
      data: { name: `${PREFIX} Mala`, refundPercent: 101 },
    });
    expect(invalid.status()).toBe(400);

    const policy = await makePolicy(ctxAdmin, { freeCancellationHours: 48, refundPercent: 100 });
    const dup = await ctxAdmin.post("reception/policies", {
      data: { name: (await (await ctxAdmin.get("reception/policies?all=1")).json() as Array<{ id: string; name: string }>).find((p) => p.id === policy.id)!.name },
    });
    expect(dup.status()).toBe(409);
    expect((await dup.json()).code).toBe("POLICY_NAME_TAKEN");

    const off = await ctxAdmin.patch(`reception/policies/${policy.id}`, { data: { active: false } });
    expect(off.status()).toBe(200);
    const active = (await (await ctxAdmin.get("reception/policies")).json()) as Array<{ id: string }>;
    expect(active.some((p) => p.id === policy.id)).toBe(false);
    const all = (await (await ctxAdmin.get("reception/policies?all=1")).json()) as Array<{ id: string }>;
    expect(all.some((p) => p.id === policy.id)).toBe(true);
  });

  test("cupo por tipo: agota con 409, la cotización lo refleja y borrar el cupo reabre", async ({ ctxAdmin }) => {
    const arrival = plusDays(todayKey(), 120);
    const departure = plusDays(arrival, 2);
    const quota = await ctxAdmin.post("reception/quotas", {
      data: { roomTypeId: f4TypeId, startDate: arrival, endDate: arrival, maxRooms: 1 },
    });
    expect(quota.status()).toBe(201);
    const quotaId = ((await quota.json()) as { id: string }).id;

    const first = await book(ctxAdmin, "Cupo1", { arrivalDate: arrival, departureDate: departure, nightlyRate: 500 });
    expect(first.status()).toBe(201);
    const firstId = ((await first.json()) as { id: string }).id;

    const second = await book(ctxAdmin, "Cupo2", { arrivalDate: arrival, departureDate: departure, nightlyRate: 500 });
    expect(second.status()).toBe(409);
    expect((await second.json()).code).toBe("ROOM_TYPE_SOLD_OUT");

    const q = `roomTypeId=${f4TypeId}&arrivalDate=${arrival}&departureDate=${departure}`;
    const sold = (await (await ctxAdmin.get(`reception/quote?${q}`)).json()) as {
      available: boolean;
      soldOutNight?: string;
    };
    expect(sold.available).toBe(false);
    expect(sold.soldOutNight).toBe(arrival);
    // Editando la primera reserva no se cuenta a sí misma.
    const self = (await (await ctxAdmin.get(`reception/quote?${q}&excludeReservationId=${firstId}`)).json()) as {
      available: boolean;
    };
    expect(self.available).toBe(true);
    const rooms = (await (
      await ctxAdmin.get(`reception/rooms/available?from=${arrival}&to=${departure}`)
    ).json()) as Array<{ type: { id: string } }>;
    expect(rooms.some((r) => r.type.id === f4TypeId)).toBe(false);

    expect((await ctxAdmin.delete(`reception/quotas/${quotaId}`)).status()).toBe(204);
    const again = await book(ctxAdmin, "Cupo3", { arrivalDate: arrival, departureDate: departure, nightlyRate: 500 });
    expect(again.status()).toBe(201);
  });

  test("tarifa de fin de semana, mínimo de noches, paquete y precio bloqueado con pagos", async ({ ctxAdmin }) => {
    const friday = nextFriday();
    const monday = plusDays(friday, 3);
    const rate = await makeRate(ctxAdmin, {
      name: `${PREFIX} FinDeSemana`,
      nightlyRate: 1000,
      weekendRate: 1500,
      minNights: 2,
      priority: 5,
      startDate: friday,
      endDate: monday,
    });

    const quote = (await (
      await ctxAdmin.get(`reception/quote?roomTypeId=${f4TypeId}&arrivalDate=${friday}&departureDate=${monday}`)
    ).json()) as { available: boolean; rates: Array<{ rateId: string; total: number; nightly: unknown[]; minNightsOk: boolean }> };
    const listed = quote.rates.find((r) => r.rateId === rate.id);
    expect(listed?.total).toBe(4000); // vie 1500 + sáb 1500 + dom 1000
    expect(listed?.nightly).toHaveLength(3);

    const created = await book(ctxAdmin, "Tarifa", { arrivalDate: friday, departureDate: monday, rateId: rate.id, nightlyRate: 1 });
    expect(created.status()).toBe(201);
    const body = (await created.json()) as {
      id: string;
      totalAmount: number;
      rate: { id: string } | null;
      pricing: { nights: unknown[]; source: string } | null;
    };
    expect(body.totalAmount).toBe(4000);
    expect(body.rate?.id).toBe(rate.id);
    expect(body.pricing?.source).toBe("RATE");
    expect(body.pricing?.nights).toHaveLength(3);

    const oneNight = await book(ctxAdmin, "MinNoches", {
      arrivalDate: friday,
      departureDate: plusDays(friday, 1),
      rateId: rate.id,
    });
    expect(oneNight.status()).toBe(422);
    expect((await oneNight.json()).code).toBe("RATE_MIN_NIGHTS");

    const outside = await book(ctxAdmin, "FueraVigencia", {
      arrivalDate: plusDays(friday, 7),
      departureDate: plusDays(friday, 9),
      rateId: rate.id,
    });
    expect(outside.status()).toBe(422);
    expect((await outside.json()).code).toBe("RATE_NOT_APPLICABLE");

    const pkg = await ctxAdmin.post("reception/packages", {
      data: {
        name: `${PREFIX} Paquete`,
        roomTypeId: f4TypeId,
        currency: "MXN",
        price: 3000,
        nights: 3,
        includes: "Desayuno",
        startDate: friday,
        endDate: friday,
      },
    });
    expect(pkg.status()).toBe(201);
    const pkgId = ((await pkg.json()) as { id: string }).id;
    const both = await book(ctxAdmin, "Ambos", { arrivalDate: friday, departureDate: monday, rateId: rate.id, packageId: pkgId });
    expect(both.status()).toBe(422);
    expect((await both.json()).code).toBe("RESERVATION_PRICING_CONFLICT");
    const wrongNights = await book(ctxAdmin, "NochesMal", { arrivalDate: friday, departureDate: plusDays(friday, 2), packageId: pkgId });
    expect(wrongNights.status()).toBe(422);
    expect((await wrongNights.json()).code).toBe("PACKAGE_NOT_APPLICABLE");
    const withPkg = await book(ctxAdmin, "Paquete", { arrivalDate: friday, departureDate: monday, packageId: pkgId });
    expect(withPkg.status()).toBe(201);
    const pkgBody = (await withPkg.json()) as { id: string; totalAmount: number; package: { id: string } | null };
    expect(pkgBody.totalAmount).toBe(3000);
    expect(pkgBody.package?.id).toBe(pkgId);

    // Con un cobro, el precio ya no se recalcula al cambiar fechas.
    const pay = await ctxAdmin.post(`reception/reservations/${body.id}/payments`, {
      headers: { "Idempotency-Key": newKey("f4-lock") },
      data: { method: "TRANSFER", amount: 100, currency: "MXN", reference: "E2E" },
    });
    expect(pay.status()).toBe(201);
    const locked = await ctxAdmin.patch(`reception/reservations/${body.id}`, {
      data: { departureDate: plusDays(friday, 2) },
    });
    expect(locked.status()).toBe(409);
    expect((await locked.json()).code).toBe("RESERVATION_PRICING_LOCKED");
  });

  test("cancelación: dentro de la ventana sin cargo; fuera, cargo CANCELLATION y reembolso sugerido", async ({
    ctxAdmin,
  }) => {
    const policy = await makePolicy(ctxAdmin, {
      freeCancellationHours: 48,
      refundPercent: 100,
      penaltyNights: 1,
      noShowNights: 1,
    });
    const rate = await makeRate(ctxAdmin, { name: `${PREFIX} ConPolitica`, cancellationPolicyId: policy.id });

    const pay = async (id: string, amount: number) => {
      const res = await ctxAdmin.post(`reception/reservations/${id}/payments`, {
        headers: { "Idempotency-Key": newKey("f4-cancel") },
        data: { method: "TRANSFER", amount, currency: "MXN", reference: "E2E" },
      });
      expect(res.status()).toBe(201);
    };
    type CancelQuote = { withinFreeWindow: boolean; penaltyAmount: number; refundSuggested: number; policy: { name: string } | null };

    // Dentro de la ventana: llega en 30 días.
    const far = await book(ctxAdmin, "CancelaLejos", {
      arrivalDate: plusDays(todayKey(), 30),
      departureDate: plusDays(todayKey(), 32),
      rateId: rate.id,
    });
    expect(far.status()).toBe(201);
    const farBody = (await far.json()) as { id: string; cancellationPolicy: { name: string } | null };
    expect(farBody.cancellationPolicy?.name).toContain("Politica");
    await pay(farBody.id, 2000);
    const farQuote = (await (await ctxAdmin.get(`reception/reservations/${farBody.id}/cancellation-quote`)).json()) as CancelQuote;
    expect(farQuote.withinFreeWindow).toBe(true);
    expect(farQuote.penaltyAmount).toBe(0);
    expect(farQuote.refundSuggested).toBe(2000);
    expect((await ctxAdmin.post(`reception/reservations/${farBody.id}/cancel`, { data: {} })).status()).toBe(200);
    const farAccount = (await (await ctxAdmin.get(`reception/reservations/${farBody.id}/account`)).json()) as {
      charges: unknown[];
    };
    expect(farAccount.charges).toHaveLength(0);

    // Fuera de la ventana: llega mañana (la ventana de 48 h ya pasó).
    const near = await book(ctxAdmin, "CancelaCerca", {
      arrivalDate: plusDays(todayKey(), 1),
      departureDate: plusDays(todayKey(), 3),
      rateId: rate.id,
    });
    expect(near.status()).toBe(201);
    const nearId = ((await near.json()) as { id: string }).id;
    await pay(nearId, 2000);
    const nearQuote = (await (await ctxAdmin.get(`reception/reservations/${nearId}/cancellation-quote`)).json()) as CancelQuote;
    expect(nearQuote.withinFreeWindow).toBe(false);
    expect(nearQuote.penaltyAmount).toBe(1000);
    expect(nearQuote.refundSuggested).toBe(1000);
    expect((await ctxAdmin.post(`reception/reservations/${nearId}/cancel`, { data: {} })).status()).toBe(200);
    const nearAccount = (await (await ctxAdmin.get(`reception/reservations/${nearId}/account`)).json()) as {
      charges: Array<{ type: string; amount: number }>;
      totals: { balance: number };
    };
    expect(nearAccount.charges.map((c) => [c.type, c.amount])).toEqual([["CANCELLATION", 1000]]);
    expect(nearAccount.totals.balance).toBe(1000);
  });

  test("no-show: con política cobra las noches configuradas", async ({ ctxAdmin }) => {
    const policy = await makePolicy(ctxAdmin, { freeCancellationHours: 24, noShowNights: 1, penaltyNights: 1 });
    const rate = await makeRate(ctxAdmin, { name: `${PREFIX} NoShow`, cancellationPolicyId: policy.id });
    const today = todayKey();
    const created = await book(ctxAdmin, "NoShowPolitica", {
      arrivalDate: today,
      departureDate: plusDays(today, 2),
      rateId: rate.id,
    });
    expect(created.status()).toBe(201);
    const id = ((await created.json()) as { id: string }).id;
    const res = await ctxAdmin.post(`reception/reservations/${id}/no-show`, { data: {} });
    expect(res.status()).toBe(200);
    const account = (await (await ctxAdmin.get(`reception/reservations/${id}/account`)).json()) as {
      charges: Array<{ type: string; amount: number }>;
    };
    expect(account.charges.map((c) => [c.type, c.amount])).toEqual([["NO_SHOW", 1000]]);
  });

  test("lista de espera: ofrece al liberarse, confirma a BOOKED y cancela", async ({ ctxAdmin }) => {
    const arrival = plusDays(todayKey(), 200);
    const departure = plusDays(arrival, 2);
    const holder = await ctxAdmin.post("reception/reservations", {
      data: {
        guestName: `${GUEST_PREFIX} Ocupa ${RUN}`,
        arrivalDate: arrival,
        departureDate: departure,
        roomTypeId: waitTypeId,
        roomId: waitRoomId,
        nightlyRate: 700,
        notes: PREFIX,
      },
    });
    expect(holder.status()).toBe(201);
    const holderId = ((await holder.json()) as { id: string }).id;
    reservationIds.push(holderId);

    const full = await ctxAdmin.post("reception/reservations", {
      data: {
        guestName: `${GUEST_PREFIX} Otro ${RUN}`,
        arrivalDate: arrival,
        departureDate: departure,
        roomTypeId: waitTypeId,
        nightlyRate: 700,
        notes: PREFIX,
      },
    });
    expect(full.status()).toBe(409);
    expect((await full.json()).code).toBe("ROOM_TYPE_SOLD_OUT");

    const entryRes = await ctxAdmin.post("reception/waitlist", {
      data: {
        roomTypeId: waitTypeId,
        arrivalDate: arrival,
        departureDate: departure,
        guestName: `${GUEST_PREFIX} Espera ${RUN}`,
        guestPhone: "555-111-2222",
        adults: 2,
      },
    });
    expect(entryRes.status()).toBe(201);
    const entry = (await entryRes.json()) as { id: string; status: string };
    expect(entry.status).toBe("WAITING");

    // Se libera el lugar: la entrada pasa a OFFERED con una reserva PENDING apartada.
    expect((await ctxAdmin.post(`reception/reservations/${holderId}/cancel`, { data: {} })).status()).toBe(200);
    const offered = (await (
      await ctxAdmin.post("reception/waitlist/table", { data: { filters: { status: "OFFERED", roomType: waitTypeId } } })
    ).json()) as { data: Array<{ id: string; status: string; reservation: { id: string; folio: string; status: string } | null; offerExpiresAt: string | null }> };
    const offer = offered.data.find((e) => e.id === entry.id);
    expect(offer?.status).toBe("OFFERED");
    expect(offer?.reservation?.status).toBe("PENDING");
    expect(offer?.offerExpiresAt).toBeTruthy();
    reservationIds.push(offer!.reservation!.id);

    // Confirmar la reserva ofrecida cierra la entrada como BOOKED.
    const confirm = await ctxAdmin.post(`reception/reservations/${offer!.reservation!.id}/confirm`, { data: {} });
    expect(confirm.status()).toBe(200);
    const booked = (await (
      await ctxAdmin.post("reception/waitlist/table", { data: { filters: { status: "BOOKED", guest: "Espera" } } })
    ).json()) as { data: Array<{ id: string }> };
    expect(booked.data.some((e) => e.id === entry.id)).toBe(true);

    // Cancelar una entrada en espera; no se puede cancelar dos veces.
    const other = (await (await ctxAdmin.post("reception/waitlist", {
      data: {
        roomTypeId: waitTypeId,
        arrivalDate: arrival,
        departureDate: departure,
        guestName: `${GUEST_PREFIX} Espera2 ${RUN}`,
      },
    })).json()) as { id: string };
    expect((await ctxAdmin.post(`reception/waitlist/${other.id}/cancel`, { data: {} })).status()).toBe(200);
    const twice = await ctxAdmin.post(`reception/waitlist/${other.id}/cancel`, { data: {} });
    expect(twice.status()).toBe(409);
    expect((await twice.json()).code).toBe("WAITLIST_INVALID_STATUS");
  });

  test("ajustes, pronóstico de ocupación y tablero", async ({ ctxAdmin, ctxEmployee }) => {
    const settings = (await (await ctxAdmin.get("reception/settings")).json()) as {
      occupancyAlertPercent: number;
      waitlistHoldMinutes: number;
    };
    expect(settings.occupancyAlertPercent).toBeGreaterThan(0);

    const denied = await ctxEmployee.put("reception/settings", { data: settings });
    expect(denied.status()).toBe(403);
    const invalid = await ctxAdmin.put("reception/settings", {
      data: { occupancyAlertPercent: 0, waitlistHoldMinutes: 10 },
    });
    expect(invalid.status()).toBe(400);
    const saved = await ctxAdmin.put("reception/settings", { data: settings });
    expect(saved.status()).toBe(200);

    const forecast = (await (await ctxAdmin.get("reception/occupancy-forecast?days=7")).json()) as {
      threshold: number;
      days: Array<{ date: string; sold: number; capacity: number; percent: number; alert: boolean }>;
    };
    expect(forecast.threshold).toBe(settings.occupancyAlertPercent);
    expect(forecast.days).toHaveLength(7);
    expect(forecast.days[0].date).toBe(todayKey());

    const dashboard = (await (await ctxAdmin.get("reception/dashboard")).json()) as {
      waitlist: { waiting: number; offered: number };
      occupancyAlert: unknown;
    };
    expect(typeof dashboard.waitlist.waiting).toBe("number");
    expect("occupancyAlert" in dashboard).toBe(true);
  });
});

test.describe("Recepción — cierre del día, reportes e historial fase 6 (E2E)", () => {
  // El cierre bloquea las escrituras de todos: va en orden y siempre se reabre/borra al terminar.
  test.describe.configure({ mode: "serial" });

  const deleteTestAudits = async (): Promise<void> => {
    await db.nightAudit.deleteMany({ where: { notes: { startsWith: E2E_NOTE } } });
  };
  test.afterAll(deleteTestAudits);

  type Issue = { code: string; count: number; items: Array<Record<string, unknown>> };
  type Precheck = { date: string; canClose: boolean; blockers: Issue[]; warnings: Issue[]; metrics: { provisional: boolean } };
  type Payment = { method: string; currency: string; amount: number };
  type Metrics = { date: string; noShows: number; payments: Payment[]; provisional: boolean; roomsSold: number };
  type AuditDetail = { id: string; folio: string; status: string; metrics: Metrics; reopenReason: string | null };

  const transferMxnOf = (payments: Payment[]): number =>
    payments.filter((p) => p.method === "TRANSFER" && p.currency === "MXN").reduce((sum, p) => sum + p.amount, 0);

  test("permisos: sin reception.audit / reception.reports responde 403", async ({ ctxEmployee, ctxAdmin }) => {
    const today = todayKey();
    expect((await ctxEmployee.get(`reception/night-audit/precheck?date=${today}`)).status()).toBe(403);
    expect((await ctxEmployee.post("reception/night-audit/close", { data: { date: today } })).status()).toBe(403);
    expect((await ctxEmployee.post("reception/night-audit/table", { data: {} })).status()).toBe(403);
    expect((await ctxEmployee.get(`reception/reports/kpis?from=${today}&to=${today}`)).status()).toBe(403);
    expect((await ctxEmployee.get("reception/guests/history?q=e2e")).status()).toBe(403);

    const day = (await (await ctxAdmin.get("reception/business-day")).json()) as { date: string; closed: boolean };
    expect(day.date).toBe(today);
    expect(typeof day.closed).toBe("boolean");
    const dashboard = (await (await ctxAdmin.get("reception/dashboard")).json()) as {
      businessDay: { date: string; closed: boolean };
    };
    expect(dashboard.businessDay.date).toBe(today);
  });

  test("reportes: validación de rango y KPIs contra los cobros del día", async ({ ctxAdmin }) => {
    const today = todayKey();
    const inverted = await ctxAdmin.get(`reception/reports/kpis?from=${today}&to=${plusDays(today, -1)}`);
    expect(inverted.status()).toBe(422);
    expect((await inverted.json()).code).toBe("REPORT_RANGE_INVALID");
    const huge = await ctxAdmin.get(`reception/reports/kpis?from=${plusDays(today, -400)}&to=${today}`);
    expect(huge.status()).toBe(422);
    expect((await huge.json()).code).toBe("REPORT_RANGE_TOO_LARGE");

    // Un cobro de hoy por transferencia: el KPI del día debe cuadrar con la tabla de cobros.
    const res = await createReservation(ctxAdmin, `${GUEST_PREFIX} Kpi ${RUN}`, today, plusDays(today, 1), 500);
    expect(res.status()).toBe(201);
    const reservation = (await res.json()) as { id: string };
    reservationIds.push(reservation.id);
    const pay = await ctxAdmin.post(`reception/reservations/${reservation.id}/payments`, {
      headers: { "Idempotency-Key": newKey("kpi") },
      data: { method: "TRANSFER", amount: 123.45, currency: "MXN", reference: "E2E-KPI" },
    });
    expect(pay.status()).toBe(201);

    const report = (await (await ctxAdmin.get(`reception/reports/kpis?from=${today}&to=${today}`)).json()) as {
      days: Metrics[];
      payments: Payment[];
      forecast: unknown[];
      totals: { roomsAvailable: number };
    };
    expect(report.days).toHaveLength(1);
    const tz = resolveTimezone();
    const dbSum = await db.reservationPayment.aggregate({
      _sum: { amount: true },
      where: {
        method: "TRANSFER",
        currency: "MXN",
        createdAt: { gte: startOfLocalDay(today, tz), lt: endOfLocalDay(today, tz) },
      },
    });
    const expected = Number(dbSum._sum.amount ?? 0);
    expect(transferMxnOf(report.days[0].payments)).toBeCloseTo(expected, 2);
    expect(transferMxnOf(report.payments)).toBeCloseTo(expected, 2);
    expect(report.forecast).toHaveLength(30);
    expect(report.totals.roomsAvailable).toBeGreaterThan(0);
  });

  test("historial del huésped: búsqueda mínima y agrupación por email", async ({ ctxAdmin }) => {
    const short = await ctxAdmin.get("reception/guests/history?q=ab");
    expect(short.status()).toBe(422);
    expect((await short.json()).code).toBe("GUEST_SEARCH_TOO_SHORT");

    const today = todayKey();
    const res = await createReservation(ctxAdmin, `${GUEST_PREFIX} Historial ${RUN}`, today, plusDays(today, 2), 700);
    expect(res.status()).toBe(201);
    const reservation = (await res.json()) as { id: string };
    reservationIds.push(reservation.id);

    const groups = (await (await ctxAdmin.get("reception/guests/history?q=E2E.Recepcion@EXAMPLE")).json()) as Array<{
      key: string;
      stays: number;
      reservations: Array<{ id: string; balance: number; currency: string }>;
    }>;
    expect(groups.length).toBeGreaterThanOrEqual(1);
    expect(groups.length).toBeLessThanOrEqual(20);
    const group = groups.find((g) => g.key === "email:e2e.recepcion@example.com");
    expect(group).toBeTruthy();
    expect(group!.reservations.some((r) => r.id === reservation.id)).toBe(true);
  });

  test("cierre: precheck con caja abierta, no-shows, bloqueo 409, reapertura", async ({
    ctxAdmin,
    ctxManager,
    ctxEmployee,
  }) => {
    const today = todayKey();
    const initial = (await (await ctxAdmin.get("reception/business-day")).json()) as { closed: boolean };
    test.skip(initial.closed, "El día de negocio ya está cerrado de verdad");

    const stayRoom = await db.hotelRoom.create({
      data: { zoneId: zoneId!, typeId: roomTypeId!, number: `${PREFIX}-F6`, status: "AVAILABLE", active: true },
    });
    extraRoomIds.push(stayRoom.id);

    // Una llegada que no se presenta y una estancia en casa con cobro.
    const noShowRes = await createReservation(ctxAdmin, `${GUEST_PREFIX} Cierre-NS ${RUN}`, today, plusDays(today, 1), 1000);
    expect(noShowRes.status()).toBe(201);
    const noShowId = ((await noShowRes.json()) as { id: string }).id;
    reservationIds.push(noShowId);
    const stayRes = await createReservation(ctxAdmin, `${GUEST_PREFIX} Cierre-Casa ${RUN}`, today, plusDays(today, 1), 800);
    expect(stayRes.status()).toBe(201);
    const stayId = ((await stayRes.json()) as { id: string }).id;
    reservationIds.push(stayId);
    expect(
      (await ctxAdmin.post(`reception/reservations/${stayId}/check-in`, { data: { roomId: stayRoom.id } })).status()
    ).toBe(200);
    const paid = await ctxAdmin.post(`reception/reservations/${stayId}/payments`, {
      headers: { "Idempotency-Key": newKey("audit") },
      data: { method: "TRANSFER", amount: 300, currency: "MXN", reference: "E2E-AUDIT" },
    });
    expect(paid.status()).toBe(201);

    // Si hay cajas o llegadas reales, el cierre real afectaría datos ajenos: solo se verifica el precheck.
    const foreignCash = await db.cashSession.count({
      where: { status: "OPEN", OR: [{ notes: null }, { NOT: { notes: { startsWith: E2E_NOTE } } }] },
    });
    const pre0 = (await (await ctxAdmin.get(`reception/night-audit/precheck?date=${today}`)).json()) as Precheck;
    const foreignArrivals = (pre0.blockers.find((b) => b.code === "AUDIT_ARRIVALS_PENDING")?.items ?? []).filter(
      (i) => !String(i.guestName).startsWith(GUEST_PREFIX)
    );
    const previousOpen = pre0.blockers.some((b) => b.code === "AUDIT_PREVIOUS_OPEN");
    expect(pre0.metrics.provisional).toBe(true);
    expect(pre0.warnings.some((w) => w.code === "BALANCE_DUE")).toBe(true);
    test.skip(
      foreignCash > 0 || foreignArrivals.length > 0 || previousOpen,
      "Hay cajas, llegadas o días previos reales: no se cierra el día en esta base"
    );

    try {
      // Caja abierta: bloquea el precheck y el cierre.
      const opened = await ctxManager.post("reception/cash-sessions/open", {
        data: { usdRate: 18.5, openingMxn: 100, notes: `${E2E_NOTE} ${RUN}-audit` },
      });
      expect(opened.status()).toBe(201);
      const session = (await opened.json()) as { id: string };
      const withCash = (await (await ctxAdmin.get(`reception/night-audit/precheck?date=${today}`)).json()) as Precheck;
      expect(withCash.canClose).toBe(false);
      expect(withCash.blockers.some((b) => b.code === "AUDIT_CASH_OPEN" && b.count >= 1)).toBe(true);
      const blockedByCash = await ctxAdmin.post("reception/night-audit/close", {
        data: { date: today, markNoShows: true, notes: `${E2E_NOTE} ${RUN}` },
      });
      expect(blockedByCash.status()).toBe(409);
      expect((await blockedByCash.json()).code).toBe("AUDIT_CASH_OPEN");

      const sessionDetail = (await (await ctxManager.get(`reception/cash-sessions/${session.id}`)).json()) as {
        expectedMxn: number;
        expectedUsd: number;
      };
      const closedCash = await ctxManager.post(`reception/cash-sessions/${session.id}/close`, {
        data: { countedMxn: sessionDetail.expectedMxn, countedUsd: sessionDetail.expectedUsd },
      });
      expect(closedCash.status()).toBe(200);

      // Llegada pendiente: bloquea salvo que se pida marcar no-shows.
      const pending = (await (await ctxAdmin.get(`reception/night-audit/precheck?date=${today}`)).json()) as Precheck;
      expect(pending.canClose).toBe(false);
      const arrivals = pending.blockers.find((b) => b.code === "AUDIT_ARRIVALS_PENDING");
      expect(arrivals?.items.some((i) => i.reservationId === noShowId)).toBe(true);
      const withFlag = (await (
        await ctxAdmin.get(`reception/night-audit/precheck?date=${today}&markNoShows=true`)
      ).json()) as Precheck;
      expect(withFlag.canClose).toBe(true);
      const blockedByArrival = await ctxAdmin.post("reception/night-audit/close", {
        data: { date: today, notes: `${E2E_NOTE} ${RUN}` },
      });
      expect(blockedByArrival.status()).toBe(409);
      expect((await blockedByArrival.json()).code).toBe("AUDIT_ARRIVALS_PENDING");

      // Fecha futura: no se puede cerrar.
      const future = await ctxAdmin.post("reception/night-audit/close", { data: { date: plusDays(today, 3) } });
      expect(future.status()).toBe(422);
      expect((await future.json()).code).toBe("AUDIT_DATE_IN_FUTURE");

      // Cierre con no-shows.
      const closed = await ctxAdmin.post("reception/night-audit/close", {
        data: { date: today, markNoShows: true, notes: `${E2E_NOTE} ${RUN}` },
      });
      expect(closed.status()).toBe(200);
      const audit = (await closed.json()) as AuditDetail;
      expect(audit.status).toBe("CLOSED");
      expect(audit.folio).toMatch(/^NA-\d{6}$/);
      expect(audit.metrics.provisional).toBe(false);
      expect(audit.metrics.noShows).toBeGreaterThanOrEqual(1);
      expect(audit.metrics.roomsSold).toBeGreaterThanOrEqual(1);
      const noShow = (await (await ctxAdmin.get(`reception/reservations/${noShowId}`)).json()) as { status: string };
      expect(noShow.status).toBe("NO_SHOW");

      const day = (await (await ctxAdmin.get("reception/business-day")).json()) as { closed: boolean; auditId?: string };
      expect(day.closed).toBe(true);
      expect(day.auditId).toBe(audit.id);
      const again = await ctxAdmin.post("reception/night-audit/close", {
        data: { date: today, notes: `${E2E_NOTE} ${RUN}` },
      });
      expect(again.status()).toBe(409);
      expect((await again.json()).code).toBe("AUDIT_ALREADY_CLOSED");

      // Día cerrado: cobros y transiciones responden 409 BUSINESS_DAY_CLOSED; las lecturas siguen.
      const payClosed = await ctxAdmin.post(`reception/reservations/${stayId}/payments`, {
        headers: { "Idempotency-Key": newKey("closed") },
        data: { method: "TRANSFER", amount: 10, currency: "MXN", reference: "E2E-LOCKED" },
      });
      expect(payClosed.status()).toBe(409);
      expect((await payClosed.json()).code).toBe("BUSINESS_DAY_CLOSED");
      const chargeClosed = await ctxAdmin.post(`reception/reservations/${stayId}/charges`, {
        data: { type: "EXTRA", description: "E2E", unitAmount: 50 },
      });
      expect(chargeClosed.status()).toBe(409);
      expect((await chargeClosed.json()).code).toBe("BUSINESS_DAY_CLOSED");
      const checkOutClosed = await ctxAdmin.post(`reception/reservations/${stayId}/check-out`, { data: {} });
      expect(checkOutClosed.status()).toBe(409);
      expect((await checkOutClosed.json()).code).toBe("BUSINESS_DAY_CLOSED");
      const cancelClosed = await ctxAdmin.post(`reception/reservations/${stayId}/cancel`, { data: {} });
      expect(cancelClosed.status()).toBe(409);
      expect((await cancelClosed.json()).code).toBe("BUSINESS_DAY_CLOSED");
      expect((await ctxAdmin.get(`reception/reservations/${stayId}/account`)).status()).toBe(200);
      const dashboard = (await (await ctxAdmin.get("reception/dashboard")).json()) as {
        businessDay: { closed: boolean };
      };
      expect(dashboard.businessDay.closed).toBe(true);

      // El KPI de un día cerrado sale de la fotografía y cuadra con los cobros.
      const report = (await (await ctxAdmin.get(`reception/reports/kpis?from=${today}&to=${today}`)).json()) as {
        days: Metrics[];
      };
      expect(report.days[0].provisional).toBe(false);
      expect(transferMxnOf(report.days[0].payments)).toBeCloseTo(transferMxnOf(audit.metrics.payments), 2);
      const table = (await (await ctxAdmin.post("reception/night-audit/table", {
        data: { filters: { status: "CLOSED" } },
      })).json()) as { data: Array<{ id: string; roomsSold: number | null }> };
      expect(table.data.find((r) => r.id === audit.id)?.roomsSold).toBe(audit.metrics.roomsSold);

      // Reabrir: exige permiso y motivo; devuelve el día a la operación y borra la fotografía.
      expect((await ctxEmployee.post(`reception/night-audit/${audit.id}/reopen`, { data: { reason: "E2E" } })).status()).toBe(403);
      expect((await ctxAdmin.post(`reception/night-audit/${audit.id}/reopen`, { data: { reason: "" } })).status()).toBe(400);
      const reopened = await ctxAdmin.post(`reception/night-audit/${audit.id}/reopen`, {
        data: { reason: "E2E reabrir el día" },
      });
      expect(reopened.status()).toBe(200);
      const reopenedBody = (await reopened.json()) as AuditDetail;
      expect(reopenedBody.status).toBe("REOPENED");
      expect(reopenedBody.reopenReason).toBe("E2E reabrir el día");
      expect(await db.dailyMetric.count({ where: { nightAuditId: audit.id } })).toBe(0);
      expect(((await (await ctxAdmin.get("reception/business-day")).json()) as { closed: boolean }).closed).toBe(false);
      const notClosed = await ctxAdmin.post(`reception/night-audit/${audit.id}/reopen`, { data: { reason: "E2E otra vez" } });
      expect(notClosed.status()).toBe(409);
      expect((await notClosed.json()).code).toBe("AUDIT_NOT_CLOSED");
      const payOpen = await ctxAdmin.post(`reception/reservations/${stayId}/payments`, {
        headers: { "Idempotency-Key": newKey("reopened") },
        data: { method: "TRANSFER", amount: 10, currency: "MXN", reference: "E2E-OPEN" },
      });
      expect(payOpen.status()).toBe(201);
    } finally {
      // Nunca dejar el día cerrado para el resto de la base de desarrollo.
      await deleteTestAudits();
    }
  });
});
