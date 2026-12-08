/**
 * Reglas PURAS de la carga del rol semanal desde Excel: resolución de celdas y
 * `plan()`. No tocan base de datos ni importan Prisma: preview y confirmación
 * arman el mismo contexto y llaman al mismo `plan()`, así que lo que el jefe
 * revisó es lo que se escribe.
 */

export const IMPORT_DAY_TYPES = ["SHIFT", "REST", "VACATION", "PERMISSION_PAID", "PERMISSION_UNPAID", "SICK", "ABSENT"] as const;
export type ImportDayType = (typeof IMPORT_DAY_TYPES)[number];

/** Topes de la carga. */
export const MAX_IMPORT_ROWS = 500;
export const MAX_IMPORT_CELLS = 3500;
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

/** Horario del catálogo, con la rejilla que importa para comparar horas. */
export interface ScheduleLite {
  id: string;
  name: string;
  active: boolean;
  days: {
    weekday: number;
    restDay: boolean;
    startTime: string | null;
    endTime: string | null;
    splitStartTime: string | null;
    splitEndTime: string | null;
  }[];
}

/** Códigos de estado que acepta una celda (sin acentos, mayúsculas). */
const STATUS_CODES: Record<string, ImportDayType> = {
  DESCANSO: "REST",
  D: "REST",
  REST: "REST",
  VACACIONES: "VACATION",
  VACACION: "VACATION",
  VAC: "VACATION",
  V: "VACATION",
  VACATION: "VACATION",
  "PERMISO CON GOCE": "PERMISSION_PAID",
  "PERMISO CGS": "PERMISSION_PAID",
  PGS: "PERMISSION_PAID",
  PG: "PERMISSION_PAID",
  "PAID PERMISSION": "PERMISSION_PAID",
  "PERMISO SIN GOCE": "PERMISSION_UNPAID",
  "PERMISO SGS": "PERMISSION_UNPAID",
  PSG: "PERMISSION_UNPAID",
  PS: "PERMISSION_UNPAID",
  "UNPAID PERMISSION": "PERMISSION_UNPAID",
  INCAPACIDAD: "SICK",
  INC: "SICK",
  I: "SICK",
  SICK: "SICK",
  FALTA: "ABSENT",
  F: "ABSENT",
  ABSENT: "ABSENT",
};

/** "PERMISO" a secas se acepta como con goce, pero la vista previa avisa. */
const AMBIGUOUS_PERMISSION = new Set(["PERMISO", "PERM", "P", "PERMISSION"]);

/** Texto de estado para la plantilla (el dropdown). */
export const STATUS_LABELS: { label: string; dayType: ImportDayType }[] = [
  { label: "VACACIONES", dayType: "VACATION" },
  { label: "PERMISO CON GOCE", dayType: "PERMISSION_PAID" },
  { label: "PERMISO SIN GOCE", dayType: "PERMISSION_UNPAID" },
  { label: "INCAPACIDAD", dayType: "SICK" },
  { label: "FALTA", dayType: "ABSENT" },
  { label: "DESCANSO", dayType: "REST" },
];

/** Sin acentos, mayúsculas y espacios colapsados: así se comparan nombres. */
export const normalizeText = (s: unknown): string =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();

const weekdayOfKey = (dayKey: string): number => {
  const js = new Date(`${dayKey}T00:00:00Z`).getUTCDay();
  return js === 0 ? 7 : js;
};

const pad = (n: number) => String(n).padStart(2, "0");

// Hora suelta: 7, 7:30, 7AM, 7 a.m., 11PM, 15:00.
const TIME_RE = /(\d{1,2})(?::(\d{2}))?\s*(A\.?\s?M\.?|P\.?\s?M\.?)?(?!\d)/g;

/** Hora "HH:mm" de un token, o null si no es una hora válida. */
const toHHMM = (hour: number, minute: number, meridian: string | undefined): string | null => {
  if (minute > 59) return null;
  if (meridian) {
    if (hour < 1 || hour > 12) return null;
    const pm = meridian.startsWith("P");
    const h = hour === 12 ? (pm ? 12 : 0) : pm ? hour + 12 : hour;
    return `${pad(h)}:${pad(minute)}`;
  }
  if (hour > 23) return null;
  return `${pad(hour)}:${pad(minute)}`;
};

export type ParsedHours =
  | { kind: "RANGE"; start: string; end: string }
  | { kind: "MANY" }
  | { kind: "NONE" };

/**
 * Entrada y salida de un texto como `7AM-3PM` o `7:00 a 15:00`. Más de dos horas
 * (dos turnos en la celda) → `MANY`. Una hora con AM/PM y la otra sin → `NONE`
 * (ambiguo: nunca se adivina).
 */
export const parseHours = (raw: string): ParsedHours => {
  const text = normalizeText(raw);
  const tokens = [...text.matchAll(TIME_RE)];
  if (tokens.length > 2) return { kind: "MANY" };
  if (tokens.length !== 2) return { kind: "NONE" };
  const [a, b] = tokens;
  // Solo separadores de rango entre las dos horas (guion, "A", "AL", "/", "HASTA").
  const between = text.slice((a.index ?? 0) + a[0].length, b.index ?? 0).trim();
  if (!/^(-|–|—|A|AL|\/|HASTA|A LAS)?$/.test(between)) return { kind: "NONE" };
  if (Boolean(a[3]) !== Boolean(b[3])) return { kind: "NONE" };
  const start = toHHMM(Number(a[1]), Number(a[2] ?? 0), a[3]?.replace(/[.\s]/g, ""));
  const end = toHHMM(Number(b[1]), Number(b[2] ?? 0), b[3]?.replace(/[.\s]/g, ""));
  if (!start || !end || start === end) return { kind: "NONE" };
  return { kind: "RANGE", start, end };
};

export type CellResolution =
  | { kind: "EMPTY" }
  | { kind: "DAY_TYPE"; dayType: Exclude<ImportDayType, "SHIFT">; assumedPaid?: boolean }
  | { kind: "SHIFT"; scheduleId: string; scheduleName: string }
  | { kind: "ERROR"; code: ImportCellErrorCode; candidates?: string[] };

export type ImportCellErrorCode =
  | "SCHEDULE_NOT_FOUND"
  | "SCHEDULE_AMBIGUOUS"
  | "SCHEDULE_INACTIVE"
  | "ONE_SHIFT_PER_CELL";

/**
 * Resuelve una celda del archivo para la fecha `dayKey`:
 *  (a) nombre exacto del horario (sin acentos ni mayúsculas),
 *  (b) código de estado (DESCANSO, VACACIONES…),
 *  (c) horas (`7AM-3PM`): el horario activo cuya entrada y salida de ESE día
 *      coinciden, solo si es único. Un turno nocturno (`11PM-7AM`) es un turno
 *      del día en que empieza, así que se compara contra la rejilla de ese día.
 * Vacío = no tocar. Nunca se inventa un horario.
 */
export const resolveCell = (raw: unknown, schedules: ScheduleLite[], dayKey: string): CellResolution => {
  const text = String(raw ?? "").trim();
  if (!text) return { kind: "EMPTY" };
  const norm = normalizeText(text);

  const byName = schedules.filter((s) => normalizeText(s.name) === norm);
  if (byName.length > 1) return { kind: "ERROR", code: "SCHEDULE_AMBIGUOUS", candidates: byName.map((s) => s.name) };
  if (byName.length === 1) {
    const s = byName[0];
    return s.active
      ? { kind: "SHIFT", scheduleId: s.id, scheduleName: s.name }
      : { kind: "ERROR", code: "SCHEDULE_INACTIVE" };
  }

  const status = STATUS_CODES[norm];
  if (status && status !== "SHIFT") {
    return {
      kind: "DAY_TYPE",
      dayType: status as Exclude<ImportDayType, "SHIFT">,
      ...(AMBIGUOUS_PERMISSION.has(norm) && { assumedPaid: true }),
    };
  }
  if (AMBIGUOUS_PERMISSION.has(norm)) return { kind: "DAY_TYPE", dayType: "PERMISSION_PAID", assumedPaid: true };

  const hours = parseHours(text);
  if (hours.kind === "MANY") return { kind: "ERROR", code: "ONE_SHIFT_PER_CELL" };
  if (hours.kind === "RANGE") {
    const weekday = weekdayOfKey(dayKey);
    const matches = schedules.filter(
      (s) =>
        s.active &&
        s.days.some(
          (d) =>
            d.weekday === weekday &&
            !d.restDay &&
            !d.splitStartTime &&
            d.startTime === hours.start &&
            d.endTime === hours.end
        )
    );
    if (matches.length === 1) return { kind: "SHIFT", scheduleId: matches[0].id, scheduleName: matches[0].name };
    if (matches.length > 1) {
      return { kind: "ERROR", code: "SCHEDULE_AMBIGUOUS", candidates: matches.map((s) => s.name) };
    }
  }
  return { kind: "ERROR", code: "SCHEDULE_NOT_FOUND" };
};

// ---------------------------------------------------------------------------
// plan()
// ---------------------------------------------------------------------------

/** Una fila del archivo tal como la lee el parser. */
export interface RosterImportRawRow {
  /** Número de fila en Excel (1 = encabezado). */
  row: number;
  employeeNumber: string;
  name: string;
  area: string;
  /** Texto crudo de los 7 días, en el orden de la semana. */
  cells: string[];
  incidents: string;
}

export interface PersonLite {
  id: string;
  name: string;
  employeeNumber: string;
  departmentId: string | null;
  departmentName: string | null;
}

/** Lo que el rol tiene hoy en un día (antes del cambio). */
export interface CurrentCell {
  dayType: ImportDayType;
  scheduleName: string | null;
  note: string | null;
}

export interface RosterImportContext {
  /** Los 7 días `YYYY-MM-DD` de la semana de nómina. */
  days: string[];
  schedules: ScheduleLite[];
  /** Personal activo con número de empleado, por número normalizado. */
  people: Map<string, PersonLite>;
  /** ¿El departamento cae dentro del alcance de quien sube el archivo? */
  inScope: (departmentId: string | null) => boolean;
  /** Rol vigente `userId|fecha`. */
  current: Map<string, CurrentCell>;
}

export type ImportRowErrorCode =
  | "EMPLOYEE_NUMBER_MISSING"
  | "EMPLOYEE_NOT_FOUND"
  | "OUT_OF_SCOPE"
  | "DUPLICATE_EMPLOYEE";

export interface ImportCellState {
  dayType: ImportDayType;
  /** Nombre del horario (solo SHIFT). */
  scheduleName: string | null;
}

export interface PlannedCell {
  date: string;
  raw: string;
  /** `KEEP` = vacío, no se toca · `SET` = se escribe · `ERROR` = celda inválida. */
  action: "KEEP" | "SET" | "ERROR";
  scheduleId: string | null;
  dayType: ImportDayType | null;
  before: ImportCellState | null;
  after: ImportCellState | null;
  /** SET que deja la celda igual que como estaba. */
  unchanged: boolean;
  error: { code: ImportCellErrorCode; candidates?: string[] } | null;
  /** Aviso (no bloquea): `PERMISSION_ASSUMED_PAID` = «PERMISO» se tomó como con goce. */
  warning: "PERMISSION_ASSUMED_PAID" | null;
}

export interface PlannedRow {
  row: number;
  employeeNumber: string;
  name: string;
  area: string;
  userId: string | null;
  departmentId: string | null;
  departmentName: string | null;
  rowError: { code: ImportRowErrorCode } | null;
  cells: PlannedCell[];
  /** INCIDENCIAS (vacío = no se toca). */
  weekNote: string | null;
  /** Fila sin errores: la confirmación la escribe. */
  valid: boolean;
}

export interface RosterImportPlan {
  rows: PlannedRow[];
  summary: {
    rows: number;
    validRows: number;
    errorRows: number;
    outOfScopeRows: number;
    /** Celdas que cambian el rol (SET que no son iguales a lo vigente). */
    changedCells: number;
    unchangedCells: number;
    errorCells: number;
    warningCells: number;
  };
}

const stateOf = (c: CurrentCell | undefined): ImportCellState | null =>
  c ? { dayType: c.dayType, scheduleName: c.scheduleName } : null;

/**
 * Resolución ÚNICA de las filas del archivo contra el sistema. Una fila con
 * cualquier error (número, alcance o celda) queda `valid = false` y no se
 * escribe; las demás sí. Lo vacío no toca nada.
 */
export const plan = (raw: RosterImportRawRow[], ctx: RosterImportContext): RosterImportPlan => {
  const seen = new Set<string>();
  const rows = raw.map((r): PlannedRow => {
    const key = normalizeText(r.employeeNumber);
    const person = key ? ctx.people.get(key) : undefined;
    let rowError: PlannedRow["rowError"] = null;
    if (!key) rowError = { code: "EMPLOYEE_NUMBER_MISSING" };
    else if (!person) rowError = { code: "EMPLOYEE_NOT_FOUND" };
    else if (!ctx.inScope(person.departmentId)) rowError = { code: "OUT_OF_SCOPE" };
    else if (seen.has(key)) rowError = { code: "DUPLICATE_EMPLOYEE" };
    if (key) seen.add(key);

    const cells = ctx.days.map((date, i): PlannedCell => {
      const text = String(r.cells[i] ?? "").trim();
      // Fuera de alcance (o sin persona válida) no se revela lo que el rol tiene hoy.
      const before = person && !rowError ? stateOf(ctx.current.get(`${person.id}|${date}`)) : null;
      const res = resolveCell(text, ctx.schedules, date);
      const empty: PlannedCell = {
        date,
        raw: text,
        action: "KEEP",
        scheduleId: null,
        dayType: null,
        before,
        after: null,
        unchanged: false,
        error: null,
        warning: null,
      };
      if (res.kind === "EMPTY") return empty;
      if (res.kind === "ERROR") {
        return { ...empty, action: "ERROR", error: { code: res.code, candidates: res.candidates } };
      }
      const after: ImportCellState =
        res.kind === "SHIFT"
          ? { dayType: "SHIFT", scheduleName: res.scheduleName }
          : { dayType: res.dayType, scheduleName: null };
      return {
        ...empty,
        action: "SET",
        scheduleId: res.kind === "SHIFT" ? res.scheduleId : null,
        dayType: after.dayType,
        after,
        unchanged: before?.dayType === after.dayType && (before?.scheduleName ?? null) === after.scheduleName,
        warning: res.kind === "DAY_TYPE" && res.assumedPaid ? "PERMISSION_ASSUMED_PAID" : null,
      };
    });

    const incidents = r.incidents.trim();
    const valid = !rowError && cells.every((c) => c.action !== "ERROR");
    return {
      row: r.row,
      employeeNumber: r.employeeNumber,
      // Con error de fila (p. ej. otra área) solo se devuelve el nombre que traía el archivo.
      name: person && !rowError ? person.name : r.name,
      area: r.area,
      userId: person?.id ?? null,
      departmentId: person?.departmentId ?? null,
      departmentName: person && !rowError ? person.departmentName : null,
      rowError,
      cells,
      weekNote: incidents ? incidents : null,
      valid,
    };
  });

  const allCells = rows.flatMap((r) => r.cells);
  return {
    rows,
    summary: {
      rows: rows.length,
      validRows: rows.filter((r) => r.valid).length,
      errorRows: rows.filter((r) => !r.valid).length,
      outOfScopeRows: rows.filter((r) => r.rowError?.code === "OUT_OF_SCOPE").length,
      changedCells: rows.filter((r) => r.valid).flatMap((r) => r.cells).filter((c) => c.action === "SET" && !c.unchanged).length,
      unchangedCells: allCells.filter((c) => c.action === "SET" && c.unchanged).length,
      errorCells: allCells.filter((c) => c.action === "ERROR").length,
      warningCells: allCells.filter((c) => c.warning).length,
    },
  };
};

/** Detalle de lo que NO se guardó (una entrada por fila; `date` = null para errores de la fila completa). */
export interface SkippedRowDetail {
  row: number;
  employeeNumber: string;
  name: string;
  problems: { date: string | null; raw: string; code: ImportRowErrorCode | ImportCellErrorCode; candidates?: string[] }[];
}

export const skippedRows = (rows: PlannedRow[]): SkippedRowDetail[] =>
  rows
    .filter((r) => !r.valid)
    .map((r) => ({
      row: r.row,
      employeeNumber: r.employeeNumber,
      name: r.name,
      problems: [
        ...(r.rowError ? [{ date: null, raw: r.employeeNumber, code: r.rowError.code }] : []),
        ...r.cells
          .filter((c) => c.action === "ERROR" && c.error)
          .map((c) => ({ date: c.date, raw: c.raw, code: (c.error as NonNullable<PlannedCell["error"]>).code, candidates: c.error?.candidates })),
      ],
    }));
