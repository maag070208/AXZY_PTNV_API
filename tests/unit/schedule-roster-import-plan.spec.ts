import { test, expect } from "@playwright/test";
import {
  parseHours,
  plan,
  resolveCell,
  type PersonLite,
  type RosterImportContext,
  type ScheduleLite,
} from "../../src/modules/schedules/services/schedule-roster-import-rules";

/**
 * Reglas puras de la carga del rol semanal: resolución de celdas (nombre,
 * estado, horas), turnos nocturnos, ambigüedad y `plan()` por fila.
 */

const week = ["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09"];

/** Horario igual los 7 días. */
const sched = (id: string, name: string, start: string, end: string, extra: Partial<ScheduleLite> = {}): ScheduleLite => ({
  id,
  name,
  active: true,
  days: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
    weekday,
    restDay: false,
    startTime: start,
    endTime: end,
    splitStartTime: null,
    splitEndTime: null,
  })),
  ...extra,
});

const schedules: ScheduleLite[] = [
  sched("m", "Matutino", "07:00", "15:00"),
  sched("v", "Vespertino", "15:00", "23:00"),
  sched("n", "Nocturno", "23:00", "07:00"),
  sched("n2", "Noche 7PM", "19:00", "03:00"),
  sched("x1", "Mixto A", "09:00", "17:00"),
  sched("x2", "Mixto B", "09:00", "17:00"),
  sched("off", "Viejo", "08:00", "16:00", { active: false }),
];

const DAY = week[0];

test.describe("parseHours", () => {
  test("AM/PM y 24 h", () => {
    expect(parseHours("7AM-3PM")).toEqual({ kind: "RANGE", start: "07:00", end: "15:00" });
    expect(parseHours("7:00 a 15:00")).toEqual({ kind: "RANGE", start: "07:00", end: "15:00" });
    expect(parseHours("11 pm - 7 am")).toEqual({ kind: "RANGE", start: "23:00", end: "07:00" });
    expect(parseHours("12AM-8AM")).toEqual({ kind: "RANGE", start: "00:00", end: "08:00" });
  });
  test("dos turnos en la celda", () => {
    expect(parseHours("7:00 a 15:00 - 15:00 a 23:00").kind).toBe("MANY");
  });
  test("ambiguo o inválido no se adivina", () => {
    expect(parseHours("7-3PM").kind).toBe("NONE");
    expect(parseHours("hola").kind).toBe("NONE");
    expect(parseHours("7AM").kind).toBe("NONE");
  });
});

test.describe("resolveCell", () => {
  test("vacío no toca", () => {
    expect(resolveCell("  ", schedules, DAY)).toEqual({ kind: "EMPTY" });
  });
  test("nombre sin acentos ni mayúsculas", () => {
    expect(resolveCell("matutino", schedules, DAY)).toMatchObject({ kind: "SHIFT", scheduleId: "m" });
  });
  test("códigos de estado", () => {
    expect(resolveCell("Descanso", schedules, DAY)).toEqual({ kind: "DAY_TYPE", dayType: "REST" });
    expect(resolveCell("VACACIONES", schedules, DAY)).toEqual({ kind: "DAY_TYPE", dayType: "VACATION" });
    expect(resolveCell("permiso con goce", schedules, DAY)).toEqual({ kind: "DAY_TYPE", dayType: "PERMISSION_PAID" });
    expect(resolveCell("Permiso sin goce", schedules, DAY)).toEqual({ kind: "DAY_TYPE", dayType: "PERMISSION_UNPAID" });
    expect(resolveCell("incapacidad", schedules, DAY)).toEqual({ kind: "DAY_TYPE", dayType: "SICK" });
    expect(resolveCell("FALTA", schedules, DAY)).toEqual({ kind: "DAY_TYPE", dayType: "ABSENT" });
  });
  test("PERMISO a secas se toma como con goce y avisa", () => {
    expect(resolveCell("PERMISO", schedules, DAY)).toEqual({ kind: "DAY_TYPE", dayType: "PERMISSION_PAID", assumedPaid: true });
  });
  test("horas que coinciden con un horario único", () => {
    expect(resolveCell("7AM-3PM", schedules, DAY)).toMatchObject({ kind: "SHIFT", scheduleId: "m" });
    expect(resolveCell("3PM-11PM", schedules, DAY)).toMatchObject({ kind: "SHIFT", scheduleId: "v" });
  });
  test("turno nocturno: un turno del día en que empieza", () => {
    expect(resolveCell("11PM-7AM", schedules, DAY)).toMatchObject({ kind: "SHIFT", scheduleId: "n" });
    expect(resolveCell("7PM-3AM", schedules, DAY)).toMatchObject({ kind: "SHIFT", scheduleId: "n2" });
  });
  test("compara contra la rejilla del día de la celda", () => {
    const onlyFriday = sched("f", "Solo viernes", "10:00", "18:00");
    onlyFriday.days = onlyFriday.days.map((d) => (d.weekday === 5 ? d : { ...d, restDay: true, startTime: null, endTime: null }));
    expect(resolveCell("10AM-6PM", [onlyFriday], "2026-12-04")).toMatchObject({ kind: "SHIFT", scheduleId: "f" }); // viernes
    expect(resolveCell("10AM-6PM", [onlyFriday], "2026-12-03")).toMatchObject({ kind: "ERROR", code: "SCHEDULE_NOT_FOUND" }); // jueves
  });
  test("dos candidatos = ambiguo, nunca se elige", () => {
    const r = resolveCell("9AM-5PM", schedules, DAY);
    expect(r).toMatchObject({ kind: "ERROR", code: "SCHEDULE_AMBIGUOUS" });
    expect(r.kind === "ERROR" && r.candidates?.sort()).toEqual(["Mixto A", "Mixto B"]);
  });
  test("inexistente o inactivo", () => {
    expect(resolveCell("5AM-1PM", schedules, DAY)).toMatchObject({ kind: "ERROR", code: "SCHEDULE_NOT_FOUND" });
    expect(resolveCell("Turno inventado", schedules, DAY)).toMatchObject({ kind: "ERROR", code: "SCHEDULE_NOT_FOUND" });
    expect(resolveCell("Viejo", schedules, DAY)).toMatchObject({ kind: "ERROR", code: "SCHEDULE_INACTIVE" });
    // Un horario inactivo no entra por horas.
    expect(resolveCell("8AM-4PM", schedules, DAY)).toMatchObject({ kind: "ERROR", code: "SCHEDULE_NOT_FOUND" });
  });
  test("dos turnos en una celda", () => {
    expect(resolveCell("7:00 a 15:00 - 15:00 a 23:00", schedules, DAY)).toMatchObject({
      kind: "ERROR",
      code: "ONE_SHIFT_PER_CELL",
    });
  });
});

test.describe("plan", () => {
  const person = (id: string, number: string, dept: string): PersonLite => ({
    id,
    name: `Persona ${number}`,
    employeeNumber: number,
    departmentId: dept,
    departmentName: dept.toUpperCase(),
  });
  const ctx = (inScope: (d: string | null) => boolean = () => true): RosterImportContext => ({
    days: week,
    schedules,
    people: new Map([
      ["101", person("u1", "101", "rec")],
      ["202", person("u2", "202", "ama")],
    ]),
    inScope,
    current: new Map([["u1|2026-12-03", { dayType: "SHIFT", scheduleName: "Matutino", note: null }]]),
  });
  const row = (n: number, employeeNumber: string, cells: string[], incidents = "") => ({
    row: n,
    employeeNumber,
    name: "",
    area: "",
    cells: [...cells, ...Array(7 - cells.length).fill("")],
    incidents,
  });

  test("aplica lo que trae, vacío no toca, y marca lo que no cambia", () => {
    const p = plan([row(2, "101", ["7AM-3PM", "", "Descanso", "VACACIONES"], "1 Hra extra")], ctx());
    const r = p.rows[0];
    expect(r.valid).toBe(true);
    expect(r.weekNote).toBe("1 Hra extra");
    expect(r.cells[0]).toMatchObject({ action: "SET", scheduleId: "m", unchanged: true });
    expect(r.cells[1].action).toBe("KEEP");
    expect(r.cells[2]).toMatchObject({ action: "SET", dayType: "REST", unchanged: false });
    expect(r.cells[3]).toMatchObject({ action: "SET", dayType: "VACATION" });
    expect(p.summary).toMatchObject({ validRows: 1, changedCells: 2, unchangedCells: 1, errorCells: 0 });
  });

  test("errores de fila: número faltante, inexistente, fuera de alcance, duplicado", () => {
    const p = plan(
      [
        row(2, "", ["7AM-3PM"]),
        row(3, "999", ["7AM-3PM"]),
        row(4, "202", ["7AM-3PM"]),
        row(5, "101", ["7AM-3PM"]),
        row(6, "101", ["7AM-3PM"]),
      ],
      ctx((d) => d === "rec")
    );
    expect(p.rows.map((r) => r.rowError?.code ?? null)).toEqual([
      "EMPLOYEE_NUMBER_MISSING",
      "EMPLOYEE_NOT_FOUND",
      "OUT_OF_SCOPE",
      null,
      "DUPLICATE_EMPLOYEE",
    ]);
    expect(p.summary).toMatchObject({ validRows: 1, errorRows: 4, outOfScopeRows: 1 });
  });

  test("una celda inválida invalida su fila y no bloquea las demás", () => {
    const p = plan([row(2, "101", ["7AM-3PM", "9AM-5PM"]), row(3, "202", ["Descanso"])], ctx());
    expect(p.rows[0].valid).toBe(false);
    expect(p.rows[0].cells[1]).toMatchObject({ action: "ERROR", error: { code: "SCHEDULE_AMBIGUOUS" } });
    expect(p.rows[1].valid).toBe(true);
    expect(p.summary).toMatchObject({ validRows: 1, errorRows: 1, errorCells: 1, changedCells: 1 });
  });

  test("PERMISO a secas: aviso en la vista previa", () => {
    const p = plan([row(2, "101", ["PERMISO", "Permiso sin goce"])], ctx());
    expect(p.rows[0].cells[0]).toMatchObject({ dayType: "PERMISSION_PAID", warning: "PERMISSION_ASSUMED_PAID" });
    expect(p.rows[0].cells[1]).toMatchObject({ dayType: "PERMISSION_UNPAID", warning: null });
    expect(p.summary.warningCells).toBe(1);
  });

  test("fuera de alcance no revela el rol de la otra área", () => {
    const c = ctx((d) => d === "rec");
    c.current.set("u2|2026-12-03", { dayType: "VACATION", scheduleName: null, note: "secreto" });
    const p = plan([row(2, "202", ["7AM-3PM"])], c);
    expect(p.rows[0].rowError?.code).toBe("OUT_OF_SCOPE");
    expect(p.rows[0].cells[0].before).toBeNull();
    expect(p.rows[0].departmentName).toBeNull();
  });

  test("idempotencia: resubir el mismo archivo no cambia nada ni duplica (userId,fecha)", () => {
    const c = ctx();
    const file = [
      row(2, "101", ["7AM-3PM", "Vacaciones", "Descanso"], "1 Hra extra"),
      row(3, "202", ["11PM-7AM"]),
    ];
    // Simula el upsert por (userId, fecha): una sola entrada por llave.
    const store = new Map(c.current);
    const apply = () => {
      const p = plan(file, { ...c, current: new Map(store) });
      for (const r of p.rows) {
        if (!r.valid || !r.userId) continue;
        for (const cell of r.cells) {
          if (cell.action === "SET" && cell.after) {
            store.set(`${r.userId}|${cell.date}`, { ...cell.after, note: null });
          }
        }
      }
      return p;
    };
    const first = apply();
    const keysAfterFirst = [...store.keys()].sort();
    const second = apply();
    expect(first.summary.changedCells).toBeGreaterThan(0);
    expect(second.summary.changedCells).toBe(0);
    expect(second.summary.unchangedCells).toBe(first.summary.changedCells + first.summary.unchangedCells);
    expect([...store.keys()].sort()).toEqual(keysAfterFirst);
  });

  test("archivo corregido: la fila que fallaba se escribe y las demás quedan igual", () => {
    const bad = plan([row(2, "101", ["7AM-3PM", "9AM-5PM"])], ctx());
    expect(bad.rows[0].valid).toBe(false);
    const fixed = plan([row(2, "101", ["7AM-3PM", "Descanso"])], ctx());
    expect(fixed.rows[0].valid).toBe(true);
    expect(fixed.rows[0].cells[0].unchanged).toBe(true);
  });
});
