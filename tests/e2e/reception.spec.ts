import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/fixtures";
import { clearReceptionPaymentsE2E, db } from "./support/db";
import { assertSafeDatabase, E2E_PREFIX, newRunId } from "./support/env";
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
/** Marca de las cajas de prueba (campo `notes`): la limpieza solo borra las suyas. */
const E2E_NOTE = E2E_PREFIX;

const DAY_MS = 86_400_000;
const todayKey = (): string => localDateKey(new Date(), resolveTimezone());
const plusDays = (dateKey: string, days: number): string =>
  new Date(Date.parse(`${dateKey}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);

const reservationIds: string[] = [];
let zoneId: string | null = null;
let roomTypeId: string | null = null;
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
  if (roomTypeId) await db.hotelRoomType.deleteMany({ where: { id: roomTypeId } });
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
      movements: unknown[];
    };
    expect(detail.expectedMxn).toBe(400);
    expect(detail.expectedUsd).toBe(20);
    expect(detail.movements).toHaveLength(3);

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
