import { test, expect } from "@playwright/test";
import type { PrismaClient } from "@prisma/client";
import { WeeklyAttendanceReports } from "../../src/modules/schedules/services/weekly-attendance-reports";
import type { WeeklyAttendanceReport } from "../../src/modules/schedules/models/entity/schedule.entity";

/** Reporte semanal guardado: cuándo se reutiliza y cuándo se rehace, sin base de datos. */

const row = (userId: string, departmentId: string, workedMin: number) =>
  ({ userId, name: userId, employeeNumber: null, clockNumbers: [], departmentId, linked: true, withoutSchedule: false, totals: { workedMin, absences: 1 } }) as never;
const week = { range: { days: [] }, rows: [row("ana", "rec", 100), row("luis", "mant", 50)], summary: {} } as unknown as WeeklyAttendanceReport;

const setup = () => {
  const state = { version: "a", now: Date.parse("2026-12-22T20:00:00Z"), computed: 0, fail: false };
  const db = { $queryRaw: async () => [{ version: state.version }] } as unknown as PrismaClient;
  const reports = new WeeklyAttendanceReports(
    async () => {
      state.computed += 1;
      if (state.fail) throw new Error("db down");
      return week;
    },
    db,
    async () => null,
    () => state.now
  );
  return { state, reports };
};

test("pantallas simultáneas y filtros comparten un solo cálculo", async () => {
  const { state, reports } = setup();
  const [all, area] = await Promise.all([
    reports.report({ date: "2026-12-21" }),
    reports.report({ date: "2026-12-22", departmentId: "rec" }),
  ]);
  expect(state.computed).toBe(1);
  expect(all.summary).toMatchObject({ people: 2, workedMin: 150, absences: 2 });
  expect(area.rows).toHaveLength(1);
  expect(area.summary).toMatchObject({ people: 1, workedMin: 100, absences: 1 });
  expect((await reports.report({ date: "2026-12-22", q: "LUI" })).summary.people).toBe(1);
  expect(state.computed).toBe(1);
});

test("se rehace al cambiar los datos y, en la semana en curso, cada minuto", async () => {
  const { state, reports } = setup();
  await reports.report({ date: "2026-12-22" });
  state.version = "b";
  await reports.report({ date: "2026-12-22" });
  expect(state.computed).toBe(2);
  state.now += 60_000;
  await reports.report({ date: "2026-12-22" });
  expect(state.computed).toBe(3);
});

test("una semana ya pasada no depende de la hora", async () => {
  const { state, reports } = setup();
  await reports.report({ date: "2026-11-10" });
  state.now += 3_600_000;
  await reports.report({ date: "2026-11-10" });
  expect(state.computed).toBe(1);
});

test("un cálculo fallido no se queda guardado", async () => {
  const { state, reports } = setup();
  state.fail = true;
  await expect(reports.report({ date: "2026-12-22" })).rejects.toThrow("db down");
  state.fail = false;
  expect((await reports.report({ date: "2026-12-22" })).rows).toHaveLength(2);
});
