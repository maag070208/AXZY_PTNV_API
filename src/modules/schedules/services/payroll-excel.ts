import * as XLSX from "xlsx";
import type { WeeklyAttendanceReport } from "../models/entity/schedule.entity";
import { buildPrePayroll, isoWeek, periodText } from "./pre-payroll";

// Se reexportan para quien ya los importaba desde aquí.
export { isoWeek, periodText };

/**
 * Excel de la pre-nómina "tal cual" lo manda RH a México: una hoja PRENOMINA
 * con un bloque por grupo (subárea si la tiene, si no el departamento), la
 * leyenda de claves y el pie con el conteo por tipo de nómina.
 */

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

export const buildPayrollWorkbook = (report: WeeklyAttendanceReport): { buffer: Buffer; period: number } => {
  const pre = buildPrePayroll(report);
  const { period, days } = pre;
  const dayNumbers = days.map((d) => d.dayOfMonth);
  const weekdays = days.map((d) => WEEKDAY_LABEL[d.weekday]);

  // Columnas: A consecutivo, B número, C nombre, D..J días, K total, L leyenda.
  const aoa: (string | number | null)[][] = [];
  const put = (r: number, c: number, v: string | number) => {
    aoa[r] ??= [];
    aoa[r][c] = v;
  };

  dayNumbers.forEach((n, i) => put(0, 3 + i, n));
  put(1, 1, "PRENOMINA SEMANAL CORRESPONDIENTE AL PERIODO No.");
  put(1, 7, period);
  put(1, 8, pre.rangeLabel);
  put(2, 2, "NOMBRE");
  dayNumbers.forEach((n, i) => put(2, 3 + i, n));
  put(2, 10, "DIAS");

  let row = 3;
  let firstBlockRow = -1;

  for (const g of pre.groups) {
    if (firstBlockRow < 0) firstBlockRow = row;
    put(row, 2, g.subarea ?? g.department);
    weekdays.forEach((w, i) => put(row, 3 + i, w));
    put(row, 10, "trab");
    row += 1;
    for (const r of g.rows) {
      put(row, 0, r.index);
      if (r.employeeNumber) put(row, 1, /^\d+$/.test(r.employeeNumber) ? Number(r.employeeNumber) : r.employeeNumber);
      put(row, 2, r.name);
      r.codes.forEach((key, i) => {
        if (key) put(row, 3 + i, key);
      });
      put(row, 10, r.worked);
      row += 1;
    }
  }

  // Leyenda en la columna L, junto al primer bloque.
  const legendStart = firstBlockRow < 0 ? 3 : firstBlockRow;
  LEGEND.forEach((text, i) => put(legendStart + i, 11, text));

  row = Math.max(row, legendStart + LEGEND.length) + 1;
  put(row, 2, "Empleados:");
  put(row + 1, 1, "SUELDOS Y SALARIOS");
  put(row + 1, 2, pre.totals.salaries);
  put(row + 2, 1, "LISTA DE RAYA");
  put(row + 2, 2, pre.totals.wageList);
  put(row + 3, 1, "TOTAL EMPLEADOS");
  put(row + 3, 2, pre.totals.total);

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
