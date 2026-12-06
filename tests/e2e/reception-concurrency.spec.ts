import { test, expect } from "./support/fixtures";
import { clearReceptionPaymentsE2E, db } from "./support/db";
import { assertSafeDatabase, newRunId } from "./support/env";
import { localDateKey, resolveTimezone } from "@core/utils/timezone";

/**
 * E2E de concurrencia — recepción (`/reception`).
 *
 * Un tipo con UNA sola habitación y N=10 peticiones simultáneas (Promise.all):
 * exactamente una gana (201) y el resto recibe 409 `ROOM_TAKEN` / `ROOM_TYPE_SOLD_OUT` / `CONCURRENT_UPDATE`;
 * en BD queda una sola reserva que ocupa la habitación. También: N cobros
 * idénticos con la misma `Idempotency-Key` dejan una sola fila de pago.
 *
 * Datos bajo el prefijo `E2E-RECEPCION` y limpieza en `afterAll`.
 */
assertSafeDatabase();

const RUN = newRunId();
const PREFIX = `E2E-RECEPCION-CONC-${RUN}`;
const N = 10;
const OCCUPYING = ["PENDING", "CONFIRMED", "CHECKED_IN"] as const;

const DAY_MS = 86_400_000;
const todayKey = (): string => localDateKey(new Date(), resolveTimezone());
const plusDays = (dateKey: string, days: number): string =>
  new Date(Date.parse(`${dateKey}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);

let zoneId: string | null = null;
let roomTypeId: string | null = null;
let roomId: string | null = null;

test.beforeAll(async () => {
  const zone = await db.hotelZone.create({ data: { name: PREFIX, kind: "FLOOR", active: true } });
  zoneId = zone.id;
  const type = await db.hotelRoomType.create({ data: { name: PREFIX, capacity: 2, active: true } });
  roomTypeId = type.id;
  const room = await db.hotelRoom.create({
    data: { zoneId: zone.id, typeId: type.id, number: `${PREFIX}-101`, status: "AVAILABLE", active: true },
  });
  roomId = room.id;
});

test.afterAll(async () => {
  await clearReceptionPaymentsE2E();
  await db.reservation.deleteMany({ where: { guestName: { startsWith: PREFIX } } });
  if (roomId) {
    await db.hotelHousekeepingTask.deleteMany({ where: { roomId } });
    await db.hotelRoomStatusChange.deleteMany({ where: { roomId } });
    await db.hotelRoom.deleteMany({ where: { id: roomId } });
  }
  if (roomTypeId) await db.hotelRoomType.deleteMany({ where: { id: roomTypeId } });
  if (zoneId) await db.hotelZone.deleteMany({ where: { id: zoneId } });
});

// CONCURRENT_UPDATE = se agotaron los reintentos Serializable: también es un rechazo válido.
const ALLOWED_LOSS_CODES = ["ROOM_TAKEN", "ROOM_TYPE_SOLD_OUT", "CONCURRENT_UPDATE"];

test.describe("Recepción — concurrencia (E2E)", () => {
  test("N creaciones simultáneas por tipo con una habitación: una sola gana", async ({ ctxManager }) => {
    const arrival = plusDays(todayKey(), 40);
    const departure = plusDays(todayKey(), 42);

    const results = await Promise.all(
      Array.from({ length: N }, async (_, i) => {
        const res = await ctxManager.post("reception/reservations", {
          data: {
            guestName: `${PREFIX} Tipo ${i}`,
            adults: 1,
            arrivalDate: arrival,
            departureDate: departure,
            roomTypeId,
            nightlyRate: 500,
            channel: "DIRECT",
          },
        });
        return { status: res.status(), body: (await res.json()) as { code?: string } };
      })
    );

    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    const losers = results.filter((r) => r.status !== 201);
    expect(losers).toHaveLength(N - 1);
    for (const loser of losers) {
      expect(loser.status).toBe(409);
      expect(ALLOWED_LOSS_CODES).toContain(loser.body.code);
    }
    const occupying = await db.reservation.count({
      where: { roomTypeId, arrivalDate: new Date(`${arrival}T00:00:00.000Z`), status: { in: [...OCCUPYING] } },
    });
    expect(occupying).toBe(1);
  });

  test("N apartados simultáneos de la misma habitación: una sola gana", async ({ ctxManager }) => {
    const arrival = plusDays(todayKey(), 50);
    const departure = plusDays(todayKey(), 52);

    const results = await Promise.all(
      Array.from({ length: N }, async (_, i) => {
        const res = await ctxManager.post("reception/reservations", {
          data: {
            guestName: `${PREFIX} Apartado ${i}`,
            adults: 1,
            arrivalDate: arrival,
            departureDate: departure,
            roomTypeId,
            roomId,
            holdMinutes: 15,
            nightlyRate: 500,
            channel: "DIRECT",
          },
        });
        return { status: res.status(), body: (await res.json()) as { code?: string } };
      })
    );

    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    for (const loser of results.filter((r) => r.status !== 201)) {
      expect(loser.status).toBe(409);
      expect(ALLOWED_LOSS_CODES).toContain(loser.body.code);
    }
    const occupying = await db.reservation.count({
      where: { roomId, arrivalDate: new Date(`${arrival}T00:00:00.000Z`), status: { in: [...OCCUPYING] } },
    });
    expect(occupying).toBe(1);
  });

  test("N cobros idénticos con la misma Idempotency-Key: una sola fila de pago", async ({ ctxManager }) => {
    const arrival = plusDays(todayKey(), 60);
    const created = await ctxManager.post("reception/reservations", {
      data: {
        guestName: `${PREFIX} Cobro`,
        adults: 1,
        arrivalDate: arrival,
        departureDate: plusDays(arrival, 1),
        roomTypeId,
        nightlyRate: 1000,
        channel: "DIRECT",
      },
    });
    expect(created.status()).toBe(201);
    const reservationId = ((await created.json()) as { id: string }).id;

    const key = `e2e-${RUN}-conc-pay`;
    const results = await Promise.all(
      Array.from({ length: N }, async () => {
        const res = await ctxManager.post(`reception/reservations/${reservationId}/payments`, {
          headers: { "Idempotency-Key": key },
          data: { method: "TRANSFER", amount: 300, currency: "MXN", reference: "E2E-CONC" },
        });
        return res.status();
      })
    );

    // Todas responden con el mismo resultado (creado o repetido), sin 5xx.
    for (const status of results) expect(status).toBe(201);
    expect(await db.reservationPayment.count({ where: { reservationId } })).toBe(1);
  });
});
