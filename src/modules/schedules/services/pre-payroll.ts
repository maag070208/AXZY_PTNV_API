import type { WeeklyAttendanceDayStatus, WeeklyAttendanceReport } from "../models/entity/schedule.entity";

/**
 * Pre-nómina semanal en forma neutra (sin formato): la consumen el Excel
 * (`payroll-excel.ts`) y el PDF de la web, para que las reglas (clave por
 * estado, agrupación, consecutivo, días trabajados, periodo) vivan en un solo lugar.
 */

/** Clave de la pre-nómina por estado del reporte semanal. Sin clave = celda vacía. */
const STATUS_KEY: Partial<Record<WeeklyAttendanceDayStatus, string>> = {
  WORKED: "X",
  OVERTIME: "X",
  INCOMPLETE: "X",
  REST_WORKED: "DT",
  REST: "D",
  ABSENCE: "F",
};
/** Claves que cuentan como día trabajado. */
const WORKED_KEYS = new Set(["X", "DT", "FT"]);

export const MONTHS = [
  "ENERO", "FEBRERO", "MARZO", "ABRIL", "MAYO", "JUNIO",
  "JULIO", "AGOSTO", "SEPTIEMBRE", "OCTUBRE", "NOVIEMBRE", "DICIEMBRE",
];

export const dateParts = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return { y, m, d, date: new Date(Date.UTC(y, m - 1, d)) };
};

/** Semana ISO 8601 de un día (`YYYY-MM-DD`). */
export const isoWeek = (key: string): number => {
  const date = dateParts(key).date;
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1);
  return Math.ceil(((date.getTime() - yearStart) / 86400000 + 1) / 7);
};

/** "DEL 26 DE NOVIEMBRE AL 2 DE DICIEMBRE DE 2026." (con ambos años si cruza de año). */
export const periodText = (firstKey: string, lastKey: string): string => {
  const a = dateParts(firstKey);
  const b = dateParts(lastKey);
  const from = `${a.d} DE ${MONTHS[a.m - 1]}${a.y !== b.y ? ` DE ${a.y}` : ""}`;
  return `DEL ${from} AL ${b.d} DE ${MONTHS[b.m - 1]} DE ${b.y}.`;
};

export interface PrePayrollDay {
  /** `YYYY-MM-DD`. */
  date: string;
  /** `getUTCDay()`: 0 = domingo. */
  weekday: number;
  dayOfMonth: number;
}

export interface PrePayrollRow {
  /** Consecutivo global (no se reinicia por grupo). */
  index: number;
  employeeNumber: string | null;
  name: string;
  /** Una clave por día; `null` = sin dato (celda vacía). */
  codes: (string | null)[];
  worked: number;
}

export interface PrePayrollGroup {
  /** Departamento en mayúsculas ("SIN DEPARTAMENTO" si no tiene). */
  department: string;
  /** Subárea en mayúsculas, si tiene. */
  subarea: string | null;
  rows: PrePayrollRow[];
}

export interface PrePayroll {
  period: number;
  rangeLabel: string;
  range: { from: string; to: string };
  days: PrePayrollDay[];
  groups: PrePayrollGroup[];
  totals: { salaries: number; wageList: number; total: number };
  /** Conteo de celdas por clave (X, D, F, DT...). */
  counts: Record<string, number>;
}

export const buildPrePayroll = (report: WeeklyAttendanceReport): PrePayroll => {
  const dayKeys = report.range.days;
  const days: PrePayrollDay[] = dayKeys.map((date) => {
    const p = dateParts(date);
    return { date, weekday: p.date.getUTCDay(), dayOfMonth: p.d };
  });

  const groups: PrePayrollGroup[] = [];
  const counts: Record<string, number> = {};
  const totals = { salaries: 0, wageList: 0, total: report.rows.length };
  let lastGroup: string | null | undefined;
  let consecutive = 0;

  for (const r of report.rows) {
    // Grupo: subárea si tiene, si no el departamento; sin departamento al final.
    const group = r.subareaId ?? r.departmentId ?? null;
    if (group !== lastGroup || lastGroup === undefined) {
      lastGroup = group;
      groups.push({
        department: (r.departmentName ?? "SIN DEPARTAMENTO").toUpperCase(),
        subarea: r.subareaName ? r.subareaName.toUpperCase() : null,
        rows: [],
      });
    }
    consecutive += 1;
    if (r.payrollType === "SALARIES") totals.salaries += 1;
    else if (r.payrollType === "WAGE_LIST") totals.wageList += 1;

    let worked = 0;
    const codes = r.days.map((d) => {
      const key = STATUS_KEY[d.status] ?? null;
      if (!key) return null;
      counts[key] = (counts[key] ?? 0) + 1;
      if (WORKED_KEYS.has(key)) worked += 1;
      return key;
    });
    groups[groups.length - 1].rows.push({
      index: consecutive,
      employeeNumber: r.employeeNumber ?? null,
      name: r.name.toUpperCase(),
      codes,
      worked,
    });
  }

  return {
    period: isoWeek(dayKeys[0]),
    rangeLabel: periodText(dayKeys[0], dayKeys[6]),
    range: { from: dayKeys[0], to: dayKeys[6] },
    days,
    groups,
    totals,
    counts,
  };
};
