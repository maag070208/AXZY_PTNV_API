import { test, expect } from "@playwright/test";
import {
  buildAlerts,
  clockConnection,
  hourlyCounts,
  isSyncStale,
  SYNC_STALE_AFTER_MS,
  type ClockFacts,
  type RosterFacts,
} from "../../src/modules/time-clock/services/clock-summary";
import { AUTH_ERROR_MESSAGE } from "../../src/modules/time-clock/services/isapi.client";

// Resumen de estado del reloj (RELOJ_DASHBOARD.md, fase 1). Lógica pura.

const clock = (over: Partial<ClockFacts> = {}): ClockFacts => ({
  serial: "S1",
  name: "Reloj",
  countsAttendance: true,
  connection: "ONLINE",
  lastSyncAt: null,
  lastSyncOk: true,
  lastSyncError: null,
  ...over,
});

const roster = (over: Partial<RosterFacts> = {}): RosterFacts => ({
  suspicious: false,
  pendingRemovals: 0,
  reappeared: 0,
  unlinked: 0,
  ...over,
});

test.describe("estado del reloj", () => {
  const now = new Date("2026-12-01T18:00:00Z");
  const recent = new Date(now.getTime() - 5 * 60_000);
  const old = new Date(now.getTime() - SYNC_STALE_AFTER_MS - 1);

  test("el último intento manda: si falló no está en línea aunque la copia sea reciente", () => {
    expect(clockConnection({ ok: false, error: "ECONNREFUSED" }, recent, now)).toBe("NO_RESPONSE");
    expect(clockConnection({ ok: false, error: AUTH_ERROR_MESSAGE }, recent, now)).toBe("PAUSED_CREDENTIALS");
    expect(clockConnection({ ok: true, error: null }, recent, now)).toBe("ONLINE");
  });

  test("sin copia, o con la copia vieja, tampoco está en línea", () => {
    expect(clockConnection(null, null, now)).toBe("NOT_READ");
    expect(clockConnection({ ok: true, error: null }, old, now)).toBe("STALE");
  });
});

test.describe("sincronización detenida", () => {
  const now = new Date("2026-12-01T18:00:00Z");

  test("sin sincronización o con más de dos horas se considera detenida", () => {
    expect(isSyncStale(null, now)).toBe(true);
    expect(isSyncStale(new Date(now.getTime() - SYNC_STALE_AFTER_MS - 1), now)).toBe(true);
    expect(isSyncStale(new Date(now.getTime() - SYNC_STALE_AFTER_MS + 60_000), now)).toBe(false);
    expect(isSyncStale(new Date("2026-11-28T16:04:00Z"), now)).toBe(true);
  });

  test("un reloj sin sincronizar alerta en rojo aunque conteste", () => {
    const [alert] = buildAlerts(clock({ connection: "STALE" }), roster());
    expect(alert).toEqual({ code: "STALE_SYNC", severity: "critical" });
  });
});

test.describe("alertas", () => {
  test("sin problemas, no hay alertas", () => {
    expect(buildAlerts(clock(), roster())).toEqual([]);
  });

  test("el reloj sin respuesta va primero, aunque haya más alertas", () => {
    const alerts = buildAlerts(
      clock({ connection: "NO_RESPONSE" }),
      roster({ pendingRemovals: 2, unlinked: 1, suspicious: true })
    );
    expect(alerts.map((a) => a.code)).toEqual(["NO_RESPONSE", "SUSPICIOUS_ROSTER", "PENDING_REMOVALS", "UNLINKED"]);
    expect(alerts[0].severity).toBe("critical");
  });

  test("credenciales rechazadas y error de sincronización", () => {
    const alerts = buildAlerts(clock({ connection: "PAUSED_CREDENTIALS", lastSyncOk: false }), roster());
    expect(alerts.map((a) => a.code)).toEqual(["CREDENTIALS", "SYNC_ERROR"]);
  });

  test("las cuentas viajan en la alerta", () => {
    const [alert] = buildAlerts(clock(), roster({ reappeared: 3 }));
    expect(alert).toEqual({ code: "REAPPEARED", severity: "warning", count: 3 });
  });
});

test.describe("checadas de hoy por hora", () => {
  const tz = "America/Mexico_City";

  test("cuenta solo las checadas del día local y las agrupa por hora", () => {
    // 2026-10-22 09:30 y 09:45 hora de México (UTC-6), y una de ayer.
    const now = new Date("2026-10-22T12:00:00Z");
    const counts = hourlyCounts(
      [
        { occurredAt: new Date("2026-10-22T15:30:00Z"), employeeNumber: "1", name: "Ana" },
        { occurredAt: new Date("2026-10-22T15:45:00Z"), employeeNumber: "2", name: "Luis" },
        { occurredAt: new Date("2026-10-21T15:30:00Z"), employeeNumber: "3", name: "Rosa" },
      ],
      tz,
      now
    );
    expect(counts).toHaveLength(24);
    expect(counts[9].count).toBe(2);
    expect(counts.reduce((sum, h) => sum + h.count, 0)).toBe(2);
    expect(counts[9].people.map((p) => p.name)).toEqual(["Ana", "Luis"]);
  });
});
