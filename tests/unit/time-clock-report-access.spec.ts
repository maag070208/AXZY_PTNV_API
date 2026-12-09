import { test, expect } from "@playwright/test";
import type { PrismaClient } from "@prisma/client";
import {
  TimeClockReportService,
  withAccessScans,
} from "../../src/modules/time-clock/services/time-clock-report.service";

// Día ya cerrado (en el pasado) para que la jornada no quede "en sitio".
const DAY = "2026-01-12";
const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00-06:00`);

const ana = {
  id: "u-ana",
  name: "Ana",
  employeeNumber: "100",
  jobTitle: null,
  active: true,
  department: null,
};
const beto = { ...ana, id: "u-beto", name: "Beto", employeeNumber: "200" };

/** BD falsa: Ana checa en el reloj y el guardia la escanea; Beto solo usa el QR. */
const fakeDb = () =>
  ({
    timeClock: { findMany: async () => [] },
    timeClockEmployee: { findMany: async () => [{ employeeNumber: "100", user: ana }] },
    timeClockPunch: {
      groupBy: async () => [{ employeeNumber: "100" }],
      findMany: async () => [
        { employeeNumber: "100", occurredAt: at("08:00") },
        { employeeNumber: "100", occurredAt: at("17:00") },
      ],
    },
    accessEvent: {
      findMany: async (args: { distinct?: string[] }) =>
        args.distinct
          ? [{ employeeId: "u-ana" }, { employeeId: "u-beto" }]
          : [
              { employeeId: "u-ana", occurredAt: at("12:00") },
              { employeeId: "u-ana", occurredAt: at("13:00") },
              { employeeId: "u-beto", occurredAt: at("09:00") },
              { employeeId: "u-beto", occurredAt: at("15:00") },
            ],
    },
    user: { findMany: async () => [beto] },
  }) as unknown as PrismaClient;

const params = (extra: Record<string, unknown> = {}) => ({
  page: 1,
  limit: 50,
  filters: { period: "DAY", date: DAY, tz: "America/Mexico_City", ...extra },
});

test.describe("reporte de entradas/salidas con QR del guardia", () => {
  test("junta reloj y QR en la misma jornada, alternando por orden", async () => {
    const report = withAccessScans(new TimeClockReportService(fakeDb()));
    const { rows } = await report.sessions(params());

    const anaRows = rows.filter((r) => r.employeeId === "u-ana");
    expect(anaRows).toHaveLength(1);
    expect(anaRows[0].entryAt).toBe(at("08:00").toISOString());
    expect(anaRows[0].exitAt).toBe(at("17:00").toISOString());

    // Beto no está en ningún reloj: entra al reporte solo por el QR.
    const betoRows = rows.filter((r) => r.employeeId === "u-beto");
    expect(betoRows).toHaveLength(1);
    expect(betoRows[0].entryAt).toBe(at("09:00").toISOString());
    expect(betoRows[0].exitAt).toBe(at("15:00").toISOString());
    expect(betoRows[0].workedMinutes).toBe(360);
  });

  test("sin withAccess (pre nómina, horas extra) solo cuenta el reloj", async () => {
    const { rows, people } = await new TimeClockReportService(fakeDb()).sessions(params());
    expect(people.map((p) => p.id)).toEqual(["u-ana"]);
    expect(rows.filter((r) => r.employeeId === "u-ana")).toHaveLength(1);
  });
});
