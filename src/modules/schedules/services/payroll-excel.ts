import * as XLSX from "xlsx";
import type { WeeklyAttendanceDayStatus, WeeklyAttendanceReport } from "../models/entity/schedule.entity";

/**
 * Excel de la pre-nómina "tal cual" lo manda RH a México: una hoja PRENOMINA
 * con un bloque por grupo (subárea si la tiene, si no el departamento), la
 * leyenda de claves y el pie con el conteo por tipo de nómina.
 */

/** Clave del Excel por estado del reporte semanal. Sin clave = celda vacía. */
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

const LEGEND = [
  "B: BAJA",
  "P: PERMISO",
  "DT: DESCANSO TRABAJADO",
  "S: SUSPENDIDO",
  "D: DESCANSO",
  "I: INCAPACIDAD",
  "FT: FESTIVO TRABAJADO",
  "PGS: PERMISO CON GOCE DE SUELDO",
  "DF: DESCANSO FESTIVO",
  "PSG: PERMISO SIN GOCE DE SUELDO",
  "DP: DIAS DE PATERNIDAD",
];

/** Índice = `getUTCDay()`. */
const WEEKDAY_LABEL = ["Dom", "LUN", "MAR.", "MIER.", "JUEV.", "VIER.", "SAB."];
const MONTHS = [
  "ENERO", "FEBRERO", "MARZO", "ABRIL", "MAYO", "JUNIO",
  "JULIO", "AGOSTO", "SEPTIEMBRE", "OCTUBRE", "NOVIEMBRE", "DICIEMBRE",
];

const parts = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return { y, m, d, date: new Date(Date.UTC(y, m - 1, d)) };
};

/** Semana ISO 8601 de un día (`YYYY-MM-DD`). */
export const isoWeek = (key: string): number => {
  const date = parts(key).date;
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1);
  return Math.ceil(((date.getTime() - yearStart) / 86400000 + 1) / 7);
};

/** "DEL 26 DE NOVIEMBRE AL 2 DE DICIEMBRE DE 2026." (con ambos años si cruza de año). */
export const periodText = (firstKey: string, lastKey: string): string => {
  const a = parts(firstKey);
  const b = parts(lastKey);
  const from = `${a.d} DE ${MONTHS[a.m - 1]}${a.y !== b.y ? ` DE ${a.y}` : ""}`;
  return `DEL ${from} AL ${b.d} DE ${MONTHS[b.m - 1]} DE ${b.y}.`;
};

export const buildPayrollWorkbook = (report: WeeklyAttendanceReport): { buffer: Buffer; period: number } => {
  const days = report.range.days;
  const period = isoWeek(days[0]);
  const dayNumbers = days.map((d) => parts(d).d);
  const weekdays = days.map((d) => WEEKDAY_LABEL[parts(d).date.getUTCDay()]);

  // Columnas: A consecutivo, B número, C nombre, D..J días, K total, L leyenda.
  const aoa: (string | number | null)[][] = [];
  const put = (r: number, c: number, v: string | number) => {
    aoa[r] ??= [];
    aoa[r][c] = v;
  };

  dayNumbers.forEach((n, i) => put(0, 3 + i, n));
  put(1, 1, "PRENOMINA SEMANAL CORRESPONDIENTE AL PERIODO No.");
  put(1, 7, period);
  put(1, 8, periodText(days[0], days[6]));
  put(2, 2, "NOMBRE");
  dayNumbers.forEach((n, i) => put(2, 3 + i, n));
  put(2, 10, "DIAS");

  let row = 3;
  let consecutive = 0;
  let lastGroup: string | null | undefined;
  let firstBlockRow = -1;
  const counts = { SALARIES: 0, WAGE_LIST: 0 };

  for (const r of report.rows) {
    // Grupo: subárea si tiene, si no el departamento; sin departamento al final.
    const group = r.subareaId ?? r.departmentId ?? null;
    if (group !== lastGroup || lastGroup === undefined) {
      lastGroup = group;
      if (firstBlockRow < 0) firstBlockRow = row;
      put(row, 2, (r.subareaName ?? r.departmentName ?? "SIN DEPARTAMENTO").toUpperCase());
      weekdays.forEach((w, i) => put(row, 3 + i, w));
      put(row, 10, "trab");
      row += 1;
    }
    consecutive += 1;
    if (r.payrollType === "SALARIES") counts.SALARIES += 1;
    else if (r.payrollType === "WAGE_LIST") counts.WAGE_LIST += 1;

    put(row, 0, consecutive);
    if (r.employeeNumber) put(row, 1, /^\d+$/.test(r.employeeNumber) ? Number(r.employeeNumber) : r.employeeNumber);
    put(row, 2, r.name.toUpperCase());
    let worked = 0;
    r.days.forEach((d, i) => {
      const key = STATUS_KEY[d.status];
      if (!key) return;
      put(row, 3 + i, key);
      if (WORKED_KEYS.has(key)) worked += 1;
    });
    put(row, 10, worked);
    row += 1;
  }

  // Leyenda en la columna L, junto al primer bloque.
  const legendStart = firstBlockRow < 0 ? 3 : firstBlockRow;
  LEGEND.forEach((text, i) => put(legendStart + i, 11, text));

  row = Math.max(row, legendStart + LEGEND.length) + 1;
  put(row, 2, "Empleados:");
  put(row + 1, 1, "SUELDOS Y SALARIOS");
  put(row + 1, 2, counts.SALARIES);
  put(row + 2, 1, "LISTA DE RAYA");
  put(row + 2, 2, counts.WAGE_LIST);
  put(row + 3, 1, "TOTAL EMPLEADOS");
  put(row + 3, 2, report.rows.length);

  const sheet = XLSX.utils.aoa_to_sheet(aoa);
  sheet["!cols"] = [
    { wch: 5 }, { wch: 24 }, { wch: 42 },
    ...days.map(() => ({ wch: 7 })),
    { wch: 7 }, { wch: 34 },
  ];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "PRENOMINA");
  const buffer = Buffer.from(XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }));
  return { buffer, period };
};
