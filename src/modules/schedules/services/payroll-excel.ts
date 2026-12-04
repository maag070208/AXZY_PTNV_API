import ExcelJS from "exceljs";
import { ISOTIPO_PUERTO_NUEVO_PNG_BASE64 } from "@core/assets/isotipoPuertoNuevo";
import type { WeeklyAttendanceReport } from "../models/entity/schedule.entity";
import { buildPrePayroll, dateParts, isoWeek, MONTHS, periodText } from "./pre-payroll";

// Se reexportan para quien ya los importaba desde aquí.
export { isoWeek, periodText };

/**
 * Excel de la pre-nómina con el formato que pidió RH: franja con logo, indicadores,
 * un bloque por grupo (subárea si la tiene, si no el departamento), claves de color,
 * días trabajados por persona, claves/resumen y firmas. Los totales y los días
 * trabajados van como fórmula para que se recalculen si RH corrige una clave.
 */

const C = {
  navy: "0D4A63",
  sky: "5BB8E0",
  skyText: "BFDBFE",
  kpiBg: "EEF2F7",
  muted: "64748B",
  faint: "94A3B8",
  ink: "0F172A",
  groupBg: "E0F2FE",
  zebra: "F8FAFC",
  line: "E2E8F0",
  white: "FFFFFF",
  short: "C2410C",
};

/** Colores por clave: [texto, fondo]. */
const KEY_COLORS: Record<string, [string, string]> = {
  X: ["15803D", "DCFCE7"],
  D: ["475569", "E2E8F0"],
  F: ["DC2626", "FEE2E2"],
  V: ["2563EB", "DBEAFE"],
  I: ["EA580C", "FFEDD5"],
  DT: ["7C3AED", "EDE9FE"],
  FT: ["C026D3", "FAE8FF"],
  DF: ["475569", "F1F5F9"],
  P: ["D97706", "FEF3C7"],
  PGS: ["B45309", "FEF3C7"],
  PSG: ["B45309", "FEF3C7"],
  DP: ["0891B2", "CFFAFE"],
  S: ["B91C1C", "FECACA"],
  B: ["FFFFFF", "1E293B"],
};

/** Claves en dos columnas, como en el formato de RH. */
const LEGEND: [string, string, string, string][] = [
  ["X", "Asistencia", "D", "Descanso"],
  ["F", "Falta", "V", "Vacaciones"],
  ["I", "Incapacidad", "DT", "Descanso trabajado"],
  ["FT", "Festivo trabajado", "DF", "Descanso festivo"],
  ["P", "Permiso", "PGS", "Permiso con goce"],
  ["PSG", "Permiso sin goce", "DP", "Días de paternidad"],
  ["S", "Suspendido", "B", "Baja"],
];

/** Índice = `getUTCDay()`. */
const WEEKDAY_LABEL = ["DOM", "LUN", "MAR", "MIÉ", "JUE", "VIE", "SÁB"];

/** Claves que cuentan como día trabajado (mismas que `pre-payroll.ts`). */
const WORKED_FORMULA_KEYS = ["X", "DT", "FT"];

const LAST_COL = 11; // K
const FIRST_DAY_COL = 4; // D

const fill = (argb: string): ExcelJS.Fill => ({ type: "pattern", pattern: "solid", fgColor: { argb: `FF${argb}` } });
const font = (color: string, size: number, bold = false): Partial<ExcelJS.Font> => ({
  name: "Arial",
  size,
  bold,
  color: { argb: `FF${color}` },
});
const edge = (color: string, style: ExcelJS.BorderStyle = "thin"): Partial<ExcelJS.Border> => ({
  style,
  color: { argb: `FF${color}` },
});

const lowerDate = (key: string, withYear: boolean) => {
  const p = dateParts(key);
  return `${p.d} de ${MONTHS[p.m - 1].toLowerCase()}${withYear ? ` de ${p.y}` : ""}`;
};

export const buildPayrollWorkbook = async (
  report: WeeklyAttendanceReport,
): Promise<{ buffer: Buffer; period: number }> => {
  const pre = buildPrePayroll(report);
  const { period, days, range } = pre;

  const workbook = new ExcelJS.Workbook();
  const ws = workbook.addWorksheet("PRENOMINA", {
    views: [{ state: "frozen", xSplit: 3, ySplit: 9, showGridLines: false }],
    pageSetup: {
      orientation: "landscape",
      paperSize: 1 as ExcelJS.PaperSize, // carta
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      horizontalCentered: true,
      margins: { left: 0.35, right: 0.35, top: 0.55, bottom: 0.55, header: 0.25, footer: 0.25 },
      printTitlesRow: "9:9",
    },
    headerFooter: {
      differentFirst: true,
      oddHeader: `&L&8&K${C.navy}PUERTO NUEVO HOTEL && VILLAS · Prenómina semanal · Periodo No. ${period}`,
      oddFooter: `&L&7&K${C.muted}Puerto Nuevo Hotel y Villas — Sistema de Control de Activos&R&7&K${C.muted}Página &P de &N`,
      firstFooter: `&L&7&K${C.muted}Puerto Nuevo Hotel y Villas — Sistema de Control de Activos&R&7&K${C.muted}Página &P de &N`,
    },
  });
  ws.columns = [
    { width: 6 }, { width: 11 }, { width: 46 },
    ...days.map(() => ({ width: 8.5 })),
    { width: 12 },
  ];

  /**
   * `mergeCells` hace que las celdas combinadas compartan el MISMO objeto de estilo
   * que la primera; si después se le pone borde a una, se lo pone a todas (rayas
   * dentro del rango). Aquí cada celda queda con su propia copia.
   */
  const merge = (r1: number, c1: number, r2: number, c2: number) => {
    ws.mergeCells(r1, c1, r2, c2);
    for (let r = r1; r <= r2; r++) {
      for (let c = c1; c <= c2; c++) {
        const cell = ws.getCell(r, c);
        cell.style = { ...cell.style };
      }
    }
  };

  const paintRow = (r: number, style: Partial<ExcelJS.Style>) => {
    for (let c = 1; c <= LAST_COL; c++) Object.assign(ws.getCell(r, c), style);
  };

  // ── Franja de encabezado (filas 1-4) ──
  ws.getRow(1).height = 20;
  ws.getRow(2).height = 30;
  ws.getRow(3).height = 10;
  ws.getRow(4).height = 4;
  ws.getRow(5).height = 8;
  for (const r of [1, 2, 3]) paintRow(r, { fill: fill(C.navy) });
  paintRow(4, { fill: fill(C.sky) });

  const brand = ws.getCell("C1");
  brand.value = "PUERTO NUEVO HOTEL & VILLAS · RECURSOS HUMANOS";
  brand.font = font(C.skyText, 8, true);
  brand.alignment = { vertical: "bottom" };

  merge(2, 3, 2, 7);
  const title = ws.getCell("C2");
  title.value = `Prenómina semanal · Periodo No. ${period}`;
  title.font = font(C.white, 16, true);
  title.alignment = { vertical: "middle" };

  merge(2, 8, 2, 11);
  const crossYear = dateParts(range.from).y !== dateParts(range.to).y;
  const periodCell = ws.getCell("H2");
  // Texto plano: los visores que no leen texto enriquecido lo pintaban oscuro sobre la franja.
  periodCell.value = `Del ${lowerDate(range.from, crossYear)} al ${lowerDate(range.to, true)}`;
  periodCell.font = font(C.white, 9, true);
  periodCell.alignment = { horizontal: "right", vertical: "middle", indent: 1 };

  const logoId = workbook.addImage({ base64: ISOTIPO_PUERTO_NUEVO_PNG_BASE64, extension: "png" });
  ws.addImage(logoId, { tl: { col: 0, row: 0 }, ext: { width: 60, height: 60 } });

  // ── Tabla: filas de datos (empieza en la 11) ──
  const firstDataRow = 11;
  const dayRange = (r: number) =>
    `${ws.getColumn(FIRST_DAY_COL).letter}${r}:${ws.getColumn(FIRST_DAY_COL + days.length - 1).letter}${r}`;
  const workedFormula = (r: number) => WORKED_FORMULA_KEYS.map((k) => `COUNTIF(${dayRange(r)},"${k}")`).join("+");

  let row = 10;
  let zebra = false;
  for (const g of pre.groups) {
    // Encabezado de grupo.
    const gr = ws.getRow(row);
    gr.height = 22;
    paintRow(row, { fill: fill(C.groupBg), border: { top: edge(C.white, "medium") } });
    merge(row, 1, row, 9);
    merge(row, 10, row, LAST_COL);
    const name = ws.getCell(row, 1);
    name.value = g.subarea ?? g.department;
    name.font = font(C.navy, 10, true);
    name.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
    name.border = { left: edge(C.sky, "thick"), top: edge(C.white, "medium") };
    const count = ws.getCell(row, 10);
    const n = g.rows.length;
    const names = `C${row + 1}:C${row + n}`;
    count.value = {
      formula: `COUNTA(${names})&IF(COUNTA(${names})=1," empleado"," empleados")`,
      result: `${n} ${n === 1 ? "empleado" : "empleados"}`,
    };
    count.font = font(C.muted, 8);
    count.alignment = { horizontal: "right", vertical: "middle", indent: 1 };
    row += 1;

    for (const r of g.rows) {
      const bg = zebra ? C.zebra : C.white;
      zebra = !zebra;
      ws.getRow(row).height = 17;
      paintRow(row, {
        fill: fill(bg),
        font: font(C.ink, 9),
        alignment: { horizontal: "center", vertical: "middle" },
        border: { bottom: edge(C.line, "hair") },
      });
      const idx = ws.getCell(row, 1);
      idx.value = r.index;
      idx.font = font(C.faint, 8);
      if (r.employeeNumber) {
        ws.getCell(row, 2).value = /^\d+$/.test(r.employeeNumber) ? Number(r.employeeNumber) : r.employeeNumber;
      }
      const nameCell = ws.getCell(row, 3);
      nameCell.value = r.name;
      nameCell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
      r.codes.forEach((key, i) => {
        const cell = ws.getCell(row, FIRST_DAY_COL + i);
        cell.font = font(C.ink, 8, true);
        cell.border = {
          left: edge(bg, "medium"),
          right: edge(bg, "medium"),
          top: edge(bg),
          bottom: edge(bg),
        };
        if (key) cell.value = key;
      });
      const worked = ws.getCell(row, LAST_COL);
      worked.value = { formula: workedFormula(row), result: r.worked };
      worked.font = font(C.ink, 10, true);
      row += 1;
    }
  }
  const lastDataRow = Math.max(row - 1, firstDataRow);

  // Colores por clave (formato condicional: siguen al editar) y días trabajados < 6 en naranja.
  const codesRef = `${ws.getColumn(FIRST_DAY_COL).letter}${firstDataRow}:${ws.getColumn(FIRST_DAY_COL + days.length - 1).letter}${lastDataRow}`;
  const topLeft = `${ws.getColumn(FIRST_DAY_COL).letter}${firstDataRow}`;
  ws.addConditionalFormatting({
    ref: codesRef,
    rules: Object.entries(KEY_COLORS).map(([key, [text, bg]], i) => ({
      type: "expression",
      priority: i + 1,
      formulae: [`${topLeft}="${key}"`],
      style: {
        font: { bold: true, color: { argb: `FF${text}` } },
        fill: { type: "pattern", pattern: "solid", bgColor: { argb: `FF${bg}` } },
      },
    })),
  });
  ws.addConditionalFormatting({
    ref: `K${firstDataRow}:K${lastDataRow}`,
    rules: [{
      type: "expression",
      priority: Object.keys(KEY_COLORS).length + 1,
      formulae: [`AND(ISNUMBER($A${firstDataRow}),K${firstDataRow}<${days.length - 1})`],
      style: { font: { bold: true, color: { argb: `FF${C.short}` } } },
    }],
  });

  // ── Indicadores (filas 6-7) ──
  const all = `$D$${firstDataRow}:$J$${lastDataRow}`;
  const countKey = (k: string) => `COUNTIF(${all},"${k}")`;
  const kpis: { cols: [number, number]; label: string; value: ExcelJS.CellValue }[] = [
    { cols: [1, 2], label: "EMPLEADOS", value: { formula: `COUNT($A$${firstDataRow}:$A$${lastDataRow})`, result: pre.totals.total } },
    { cols: [3, 3], label: "SUELDOS Y SALARIOS", value: pre.totals.salaries },
    { cols: [4, 5], label: "LISTA DE RAYA", value: pre.totals.wageList },
    { cols: [6, 7], label: "FALTAS", value: { formula: countKey("F"), result: pre.counts.F ?? 0 } },
    { cols: [8, 9], label: "DESCANSOS TRABAJADOS", value: { formula: countKey("DT"), result: pre.counts.DT ?? 0 } },
    {
      cols: [10, 11],
      label: "DÍAS VAC. / INCAPACIDAD",
      value: { formula: `${countKey("V")}+${countKey("I")}`, result: (pre.counts.V ?? 0) + (pre.counts.I ?? 0) },
    },
  ];
  ws.getRow(6).height = 18;
  ws.getRow(7).height = 26;
  ws.getRow(8).height = 10;
  for (const k of kpis) {
    const [a, b] = k.cols;
    for (const r of [6, 7]) {
      if (b > a) merge(r, a, r, b);
      for (let c = a; c <= b; c++) {
        const cell = ws.getCell(r, c);
        cell.fill = fill(C.kpiBg);
        cell.border = {
          ...(c === a ? { left: edge(C.white, "thick") } : {}),
          ...(c === b ? { right: edge(C.white, "thick") } : {}),
        };
      }
    }
    const label = ws.getCell(6, a);
    label.value = k.label;
    label.font = font(C.muted, 7, true);
    label.alignment = { horizontal: "left", vertical: "bottom", indent: 1, shrinkToFit: true };
    const value = ws.getCell(7, a);
    value.value = k.value;
    value.font = font(C.navy, 15, true);
    value.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  }

  // ── Encabezado de la tabla (fila 9) ──
  const head = ws.getRow(9);
  head.height = 30;
  const headers = [
    "#", "No.", "NOMBRE",
    ...days.map((d) => `${WEEKDAY_LABEL[d.weekday]}\n${d.dayOfMonth}`),
    "DÍAS TRAB.",
  ];
  headers.forEach((text, i) => {
    const cell = head.getCell(i + 1);
    cell.value = text;
    cell.fill = fill(C.navy);
    cell.font = font(C.white, 8, true);
    cell.alignment = { horizontal: i === 2 ? "left" : "center", vertical: "middle", wrapText: true, indent: i === 2 ? 1 : 0 };
  });

  // ── Claves y resumen ──
  if (lastDataRow >= firstDataRow) ws.getRow(lastDataRow).addPageBreak();
  const top = lastDataRow + 2;
  const box = (r1: number, r2: number, c1: number, c2: number) => {
    for (let r = r1; r <= r2; r++) {
      for (let c = c1; c <= c2; c++) {
        const cell = ws.getCell(r, c);
        cell.border = {
          ...cell.border,
          ...(r === r1 ? { top: edge(C.line) } : {}),
          ...(r === r2 ? { bottom: edge(C.line) } : {}),
          ...(c === c1 ? { left: edge(C.line) } : {}),
          ...(c === c2 ? { right: edge(C.line) } : {}),
        };
      }
    }
  };
  const sectionTitle = (r: number, c: number, text: string) => {
    const cell = ws.getCell(r, c);
    cell.value = text;
    cell.font = font(C.navy, 8, true);
    cell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  };
  const chip = (r: number, c: number, key: string) => {
    const [text, bg] = KEY_COLORS[key];
    const cell = ws.getCell(r, c);
    cell.value = key;
    cell.fill = fill(bg);
    cell.font = font(text, 8, true);
    cell.alignment = { horizontal: "center", vertical: "middle" };
    cell.border = { left: edge(C.white, "medium"), right: edge(C.white, "medium"), top: edge(C.white), bottom: edge(C.white) };
  };
  const text = (r: number, c: number, value: string) => {
    const cell = ws.getCell(r, c);
    cell.value = value;
    cell.font = font(C.ink, 9);
    cell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  };

  ws.getRow(top).height = 20;
  sectionTitle(top, 1, "CLAVES");
  sectionTitle(top, 7, "RESUMEN");
  LEGEND.forEach(([k1, t1, k2, t2], i) => {
    const r = top + 1 + i;
    ws.getRow(r).height = 17;
    chip(r, 2, k1);
    text(r, 3, t1);
    chip(r, 4, k2);
    text(r, 5, t2);
  });
  const bottom = top + LEGEND.length;
  box(top, bottom, 1, 6);
  box(top, bottom, 7, LAST_COL);

  const summary: [string, ExcelJS.CellValue, boolean][] = [
    ["Sueldos y salarios", { formula: "C7", result: pre.totals.salaries }, false],
    ["Lista de raya", { formula: "D7", result: pre.totals.wageList }, false],
    ["TOTAL EMPLEADOS", { formula: `K${top + 1}+K${top + 2}`, result: pre.totals.salaries + pre.totals.wageList }, true],
  ];
  summary.forEach(([label, value, total], i) => {
    const r = top + 1 + i;
    merge(r, 7, r, 10);
    const l = ws.getCell(r, 7);
    l.value = label;
    l.font = total ? font(C.navy, 10, true) : font(C.ink, 9);
    l.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
    const v = ws.getCell(r, LAST_COL);
    v.value = value;
    v.font = total ? font(C.navy, 13, true) : font(C.ink, 10, true);
    v.alignment = { horizontal: "right", vertical: "middle", indent: 1 };
    for (let c = 7; c <= LAST_COL; c++) {
      const cell = ws.getCell(r, c);
      cell.border = {
        ...cell.border,
        ...(total ? { top: edge(C.navy, "medium") } : { bottom: edge(C.line) }),
      };
    }
  });

  // ── Firmas ──
  const signRow = bottom + 4;
  ws.getRow(signRow - 1).height = 30;
  const signatures: [number, number, string][] = [
    [2, 3, "Elaboró · Recursos Humanos"],
    [5, 7, "Revisó · Contabilidad"],
    [9, 11, "Autorizó · Dirección"],
  ];
  for (const [a, b, label] of signatures) {
    merge(signRow, a, signRow, b);
    const cell = ws.getCell(signRow, a);
    cell.value = label;
    cell.font = font(C.muted, 8);
    cell.alignment = { horizontal: "center", vertical: "middle" };
    for (let c = a; c <= b; c++) ws.getCell(signRow, c).border = { top: edge(C.ink) };
  }

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  return { buffer, period };
};
