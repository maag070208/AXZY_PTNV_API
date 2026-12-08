import ExcelJS from "exceljs";
import type { Prisma, PrismaClient } from "@prisma/client";
import * as XLSX from "xlsx";
import { prismaClient } from "@core/config/database";
import { HttpError } from "@core/middlewares/error.middleware";
import { scopeOf, staffRoleKeys, withinScope, type UserPermissions } from "@core/permissions";
import { assertDateKey } from "@core/utils/timezone";
import type { AuditLogger } from "@modules/users/services/user.service";
import {
  MAX_IMPORT_CELLS,
  MAX_IMPORT_ROWS,
  STATUS_LABELS,
  normalizeText,
  plan,
  skippedRows,
  type CurrentCell,
  type ImportDayType,
  type PersonLite,
  type RosterImportContext,
  type RosterImportPlan,
  type RosterImportRawRow,
  type ScheduleLite,
} from "./schedule-roster-import-rules";
import type { ScheduleRosterService } from "./schedule-roster.service";
import { dateKeyOf, toUtcDate } from "./workday-rules";

export * from "./schedule-roster-import-rules";

type Db = Prisma.TransactionClient | PrismaClient;

const WEEKDAY_ES = ["DOM", "LUN", "MAR", "MIÉ", "JUE", "VIE", "SÁB"];
const MS_PER_DAY = 86_400_000;

/** `JUE 03/12` de un `YYYY-MM-DD`. */
export const dayHeaderLabel = (dayKey: string): string => {
  const d = new Date(`${dayKey}T00:00:00Z`);
  const [, m, day] = dayKey.split("-");
  return `${WEEKDAY_ES[d.getUTCDay()]} ${day}/${m}`;
};

/** `dd/mm` de un `YYYY-MM-DD`, para comparar contra los encabezados del archivo. */
const ddmm = (dayKey: string): string => {
  const [, m, d] = dayKey.split("-");
  return `${d}/${m}`;
};

// ---------------------------------------------------------------------------
// Lectura del archivo
// ---------------------------------------------------------------------------

const EMPLOYEE_HEADERS = ["NO. EMPLEADO", "NO EMPLEADO", "NUMERO DE EMPLEADO", "NUM EMPLEADO", "NUMERO EMPLEADO", "EMPLEADO NO", "NUMERO", "EMPLOYEE NO", "EMPLOYEE NUMBER"];
const NAME_HEADERS = ["NOMBRE", "NAME"];
const AREA_HEADERS = ["AREA", "DEPARTAMENTO", "DEPARTMENT"];
const INCIDENT_HEADERS = ["INCIDENCIAS", "INCIDENCIA", "INCIDENTS"];

export interface ParsedRosterFile {
  /** `dd/mm` de los 7 días tal como vienen en el encabezado. */
  headerDays: string[];
  rows: RosterImportRawRow[];
}

const cellText = (v: unknown): string => String(v ?? "").trim();

/**
 * Lee la primera hoja: busca el encabezado por título (en las primeras filas),
 * toma las 7 columnas con fecha `dd/mm` y devuelve una fila por renglón con
 * número de empleado. Los renglones sin número y sin celdas (secciones por
 * área, vacíos) se ignoran; uno sin número pero con celdas llenas es error de fila.
 */
export const parseRosterFile = (buffer: Buffer): ParsedRosterFile => {
  let sheet: XLSX.WorkSheet | undefined;
  try {
    const workbook = XLSX.read(buffer, { type: "buffer" });
    sheet = workbook.Sheets[workbook.SheetNames[0]];
  } catch {
    throw new HttpError(400, "ROSTER_IMPORT_NO_HEADER");
  }
  if (!sheet) throw new HttpError(400, "ROSTER_IMPORT_NO_HEADER");
  const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: "" });

  const find = (header: unknown[], names: string[]) =>
    header.findIndex((h) => names.includes(normalizeText(h)));
  let headerIndex = -1;
  for (let i = 0; i < Math.min(grid.length, 15); i++) {
    const row = grid[i];
    const dayCols = row.filter((h) => /\d{1,2}\/\d{1,2}/.test(cellText(h))).length;
    if (find(row, EMPLOYEE_HEADERS) >= 0 && dayCols >= 7) {
      headerIndex = i;
      break;
    }
  }
  if (headerIndex < 0) throw new HttpError(400, "ROSTER_IMPORT_NO_HEADER");

  const header = grid[headerIndex];
  const numberCol = find(header, EMPLOYEE_HEADERS);
  const nameCol = find(header, NAME_HEADERS);
  const areaCol = find(header, AREA_HEADERS);
  const incidentCol = find(header, INCIDENT_HEADERS);
  const dayCols: number[] = [];
  const headerDays: string[] = [];
  header.forEach((h, i) => {
    const m = /(\d{1,2})\/(\d{1,2})/.exec(cellText(h));
    if (m && dayCols.length < 7) {
      dayCols.push(i);
      headerDays.push(`${m[1].padStart(2, "0")}/${m[2].padStart(2, "0")}`);
    }
  });

  const rows: RosterImportRawRow[] = [];
  let cellCount = 0;
  for (let i = headerIndex + 1; i < grid.length; i++) {
    const line = grid[i];
    const employeeNumber = numberCol >= 0 ? cellText(line[numberCol]) : "";
    const cells = dayCols.map((c) => cellText(line[c]));
    const incidents = incidentCol >= 0 ? cellText(line[incidentCol]) : "";
    // Sección por área o renglón vacío: sin número y sin nada que aplicar.
    if (!employeeNumber && cells.every((c) => !c) && !incidents) continue;
    cellCount += cells.filter(Boolean).length;
    rows.push({
      row: i + 1,
      employeeNumber,
      name: nameCol >= 0 ? cellText(line[nameCol]) : "",
      area: areaCol >= 0 ? cellText(line[areaCol]) : "",
      cells,
      incidents,
    });
    if (rows.length > MAX_IMPORT_ROWS || cellCount > MAX_IMPORT_CELLS) {
      throw new HttpError(400, "ROSTER_IMPORT_TOO_MANY_ROWS", { max: MAX_IMPORT_ROWS });
    }
  }
  if (rows.length === 0) throw new HttpError(400, "ROSTER_IMPORT_EMPTY");
  return { headerDays, rows };
};

// ---------------------------------------------------------------------------
// Servicio
// ---------------------------------------------------------------------------

export interface RosterImportPreview extends RosterImportPlan {
  week: { start: string; days: string[]; closed: boolean };
}

export class ScheduleRosterImportService {
  constructor(
    private readonly db: PrismaClient = prismaClient,
    private readonly roster: ScheduleRosterService,
    private readonly audit?: AuditLogger
  ) {}

  /** Previsualización: resuelve sin escribir nada. */
  async preview(
    buffer: Buffer,
    weekDate: string,
    actor: UserPermissions | undefined
  ): Promise<RosterImportPreview> {
    this.roster.scopeDepartment(actor, "schedules.manage");
    const days = await this.roster.weekDays(assertDateKey(weekDate));
    const parsed = parseRosterFile(buffer);
    this.assertWeek(parsed, days);
    const result = plan(parsed.rows, await this.context(this.db, days, parsed.rows, actor));
    return { ...result, week: { start: days[0], days, closed: await this.isClosed(days) } };
  }

  /**
   * Confirmación: vuelve a resolver el archivo DENTRO de la transacción y
   * escribe solo las filas sin errores (upsert por persona y día; lo vacío no
   * se toca). 409 si la semana está cerrada; 403 si hay personas fuera del alcance.
   */
  async confirm(
    buffer: Buffer,
    fileName: string | null,
    weekDate: string,
    actorId: string | undefined,
    actor: UserPermissions | undefined
  ) {
    this.roster.scopeDepartment(actor, "schedules.manage");
    const days = await this.roster.weekDays(assertDateKey(weekDate));
    const parsed = parseRosterFile(buffer);
    this.assertWeek(parsed, days);
    await this.roster.assertOpen(days);

    const outcome = await this.db.$transaction(async (tx) => {
      const result = plan(parsed.rows, await this.context(tx, days, parsed.rows, actor));
      if (result.summary.outOfScopeRows > 0) throw new HttpError(403, "ROSTER_IMPORT_OUT_OF_SCOPE");

      let cells = 0;
      let notes = 0;
      for (const row of result.rows) {
        if (!row.valid || !row.userId) continue;
        for (const cell of row.cells) {
          if (cell.action !== "SET" || !cell.dayType) continue;
          const data = {
            scheduleId: cell.dayType === "SHIFT" ? cell.scheduleId : null,
            dayType: cell.dayType,
            restDay: cell.dayType === "REST",
            // La nota del día solo la pone el editor; la carga no la borra ni la cambia.
          };
          await tx.scheduleRosterEntry.upsert({
            where: { userId_date: { userId: row.userId, date: toUtcDate(cell.date) } },
            create: { userId: row.userId, date: toUtcDate(cell.date), ...data, createdById: actorId ?? null },
            update: { ...data, createdById: actorId ?? null },
          });
          cells += 1;
        }
        if (row.weekNote) {
          await this.roster.upsertWeekNote(tx, row.userId, days[0], row.weekNote, actorId);
          notes += 1;
        }
      }
      return { result, cells, notes };
    });

    const departments = [
      ...new Set(outcome.result.rows.filter((r) => r.valid).flatMap((r) => (r.departmentName ? [r.departmentName] : []))),
    ];
    await this.audit?.({
      action: "SCHEDULE_ROSTER_IMPORTED",
      entityType: "ScheduleRosterEntry",
      entityId: days[0],
      userId: actorId,
      newState: {
        file: fileName,
        week: days[0],
        departments,
        rows: outcome.result.summary.validRows,
        skippedRows: outcome.result.summary.errorRows,
        cells: outcome.cells,
        weekNotes: outcome.notes,
      },
    });
    return {
      week: days[0],
      rowsApplied: outcome.result.summary.validRows,
      rowsSkipped: outcome.result.summary.errorRows,
      /** Cada fila no guardada con su día y motivo (el resumen de la web). */
      skipped: skippedRows(outcome.result.rows),
      cellsWritten: outcome.cells,
      weekNotes: outcome.notes,
    };
  }

  /** Los encabezados del archivo deben ser los 7 días de la semana pedida; si no, error de archivo. */
  private assertWeek(parsed: ParsedRosterFile, days: string[]): void {
    if (parsed.headerDays.length !== 7 || days.some((d, i) => ddmm(d) !== parsed.headerDays[i])) {
      throw new HttpError(400, "ROSTER_IMPORT_WRONG_WEEK", { week: `${ddmm(days[0])} – ${ddmm(days[6])}` });
    }
  }

  private async isClosed(days: string[]): Promise<boolean> {
    try {
      await this.roster.assertOpen(days);
      return false;
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) return true;
      throw e;
    }
  }

  /** Arma el contexto de `plan()` con el lector de base dado (cliente o transacción). */
  private async context(
    db: Db,
    days: string[],
    rows: RosterImportRawRow[],
    actor: UserPermissions | undefined
  ): Promise<RosterImportContext> {
    const numbers = [...new Set(rows.map((r) => r.employeeNumber.trim()).filter(Boolean))];
    const [users, schedules] = await Promise.all([
      db.user.findMany({
        where: { role: { in: staffRoleKeys() }, active: true, employeeNumber: { in: numbers } },
        select: { id: true, name: true, employeeNumber: true, department: { select: { id: true, name: true } } },
      }),
      db.schedule.findMany({ include: { days: true } }),
    ]);
    const people = new Map<string, PersonLite>(
      users.map((u) => [
        normalizeText(u.employeeNumber),
        {
          id: u.id,
          name: u.name,
          employeeNumber: u.employeeNumber as string,
          departmentId: u.department?.id ?? null,
          departmentName: u.department?.name ?? null,
        },
      ])
    );
    const current = await db.scheduleRosterEntry.findMany({
      where: {
        userId: { in: users.map((u) => u.id) },
        date: { gte: toUtcDate(days[0]), lt: new Date(toUtcDate(days[6]).getTime() + MS_PER_DAY) },
      },
      include: { schedule: { select: { name: true } } },
    });
    const scope = actor ? scopeOf(actor, "schedules.manage") : "ALL";
    return {
      days,
      schedules: schedules.map(
        (s): ScheduleLite => ({
          id: s.id,
          name: s.name,
          active: s.active,
          days: s.days.map((d) => ({
            weekday: d.weekday,
            restDay: d.restDay,
            startTime: d.startTime,
            endTime: d.endTime,
            splitStartTime: d.splitStartTime,
            splitEndTime: d.splitEndTime,
          })),
        })
      ),
      people,
      inScope: (departmentId) => !actor || withinScope(actor, scope, { departmentId }),
      current: new Map<string, CurrentCell>(
        current.map((e) => [
          `${e.userId}|${dateKeyOf(e.date)}`,
          { dayType: e.dayType as ImportDayType, scheduleName: e.schedule?.name ?? null, note: e.note },
        ])
      ),
    };
  }

  // -------------------------------------------------------------------------
  // Plantilla
  // -------------------------------------------------------------------------

  /**
   * Plantilla .xlsx de la semana de nómina de `weekDate`: personal de TODOS los
   * departamentos del alcance (o del elegido), una sección por área, los 7 días
   * con su fecha, INCIDENCIAS y un dropdown con los horarios activos y los estados.
   */
  async template(weekDate: string, departmentId: string | undefined, actor: UserPermissions | undefined): Promise<Buffer> {
    const scopeDept = this.roster.scopeDepartment(actor, "schedules.manage");
    if (scopeDept && departmentId && departmentId !== scopeDept) throw new HttpError(403, "FORBIDDEN");
    const dept = scopeDept ?? departmentId;
    const days = await this.roster.weekDays(assertDateKey(weekDate));

    const [people, schedules] = await Promise.all([
      this.db.user.findMany({
        where: {
          AND: [
            { role: { in: staffRoleKeys() }, active: true, employeeNumber: { not: null } },
            ...(dept ? [{ departmentId: dept }] : []),
          ],
        },
        select: { name: true, employeeNumber: true, department: { select: { name: true, sortOrder: true } } },
      }),
      this.db.schedule.findMany({
        where: { active: true },
        orderBy: { name: "asc" },
        include: { days: { orderBy: { weekday: "asc" } } },
      }),
    ]);
    people.sort(
      (a, b) =>
        (a.department?.sortOrder ?? 9999) - (b.department?.sortOrder ?? 9999) ||
        (a.department?.name ?? "").localeCompare(b.department?.name ?? "", "es") ||
        a.name.localeCompare(b.name, "es")
    );

    const wb = new ExcelJS.Workbook();
    // Instructivo ARRIBA de la tabla, en la misma hoja: los jefes no abren
    // otras pestañas. La carga busca el encabezado en las primeras 15 filas,
    // así que estas filas no estorban.
    const guide = [
      `CÓMO LLENAR ESTA HOJA · Semana del ${dayHeaderLabel(days[0])} al ${dayHeaderLabel(days[6])}`,
      "1) En cada día pon el turno: elígelo de la lista o escribe las horas, por ejemplo 7AM-3PM, 3PM-11PM, 11PM-7AM.",
      "2) Si ese día no trabaja escribe: DESCANSO, VACACIONES, PERMISO CON GOCE, PERMISO SIN GOCE, INCAPACIDAD o FALTA.",
      "3) Un turno por celda. El turno de noche (11PM-7AM) va en el día en que EMPIEZA. Celda vacía = ese día no se cambia.",
      "4) NO cambies el No. EMPLEADO ni las fechas de los encabezados. Guarda el archivo y súbelo en Horarios → Rol semanal → Cargar.",
    ];
    const headerRow = guide.length + 2;
    const ws = wb.addWorksheet("Rol", { views: [{ state: "frozen", ySplit: headerRow, xSplit: 2 }] });
    const lists = wb.addWorksheet("Listas", { state: "hidden" });
    const info = wb.addWorksheet("Instrucciones");

    const options = [...schedules.map((s) => s.name), ...STATUS_LABELS.map((s) => s.label)];
    options.forEach((o, i) => (lists.getCell(i + 1, 1).value = o));

    const headers = ["No. EMPLEADO", "NOMBRE", "ÁREA", ...days.map(dayHeaderLabel), "INCIDENCIAS"];
    guide.forEach((text, i) => {
      const r = ws.getRow(i + 1);
      r.getCell(1).value = text;
      ws.mergeCells(i + 1, 1, i + 1, headers.length);
      r.font = { bold: i === 0, size: i === 0 ? 13 : 11, color: { argb: "FF5A3E00" } };
      r.alignment = { vertical: "middle", wrapText: true };
      r.height = i === 0 ? 22 : 18;
      r.getCell(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF4CC" } };
    });
    ws.getRow(headerRow).values = headers;
    const head = ws.getRow(headerRow);
    head.font = { bold: true, color: { argb: "FFFFFFFF" } };
    head.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    head.height = 26;
    head.eachCell((c) => (c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A5F" } }));
    ws.columns = [
      { width: 14 },
      { width: 32 },
      { width: 22 },
      ...days.map(() => ({ width: 15 })),
      { width: 32 },
    ];

    let currentArea: string | null = null;
    for (const p of people) {
      const area = p.department?.name ?? "SIN ÁREA";
      if (area !== currentArea) {
        currentArea = area;
        // Sección por área, como en la hoja de papel: sin número ni celdas, la carga la ignora.
        const section = ws.addRow(["", "", area]);
        section.font = { bold: true, color: { argb: "FF1E3A5F" } };
        section.eachCell({ includeEmpty: true }, (c) => (c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCE6F2" } }));
        for (let c = 1; c <= headers.length; c++) section.getCell(c).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCE6F2" } };
      }
      const row = ws.addRow([p.employeeNumber, p.name, area]);
      row.getCell(1).numFmt = "@";
      row.getCell(1).value = String(p.employeeNumber);
      for (let c = 4; c <= 10; c++) {
        const cell = row.getCell(c);
        cell.alignment = { horizontal: "center" };
        cell.dataValidation = {
          type: "list",
          allowBlank: true,
          formulae: [`Listas!$A$1:$A$${options.length}`],
          showErrorMessage: false,
          // Globo de ayuda al pararse en la celda.
          showInputMessage: true,
          promptTitle: "Turno o estado",
          prompt: "Elige de la lista o escribe las horas (7AM-3PM). Si no trabaja: DESCANSO, VACACIONES, PERMISO, INCAPACIDAD o FALTA.",
        };
      }
    }

    info.columns = [{ width: 110 }];
    const lines = [
      `Rol semanal del ${dayHeaderLabel(days[0])} al ${dayHeaderLabel(days[6])}.`,
      "Llena una celda por persona y día: elige un horario de la lista o escribe las horas (7AM-3PM, 11PM-7AM, 7:00 a 15:00).",
      "Estados: VACACIONES, PERMISO CON GOCE, PERMISO SIN GOCE, INCAPACIDAD, FALTA, DESCANSO. «PERMISO» a secas se toma como con goce (la vista previa lo avisa). Celda vacía = no se toca ese día.",
      "Un turno por celda: si hay rotación, se pone día por día. Un turno nocturno (11PM-7AM) se anota en el día en que empieza.",
      "No cambies el No. EMPLEADO ni los encabezados con la fecha: la carga se rechaza si la semana no coincide.",
      "INCIDENCIAS es informativa (por ejemplo, 1 Hra extra): se guarda como nota de la semana; las horas extra salen de las checadas.",
      "Si falta un horario en la lista, pide que lo creen en Horarios; la carga no crea horarios nuevos.",
      "",
      "Horarios activos:",
      ...schedules.map((s) => {
        const d = s.days.find((x) => !x.restDay && x.startTime && x.endTime);
        return d ? `  ${s.name}  (${d.startTime}-${d.endTime})` : `  ${s.name}`;
      }),
    ];
    lines.forEach((l, i) => (info.getCell(i + 1, 1).value = l));
    info.getCell(1, 1).font = { bold: true, size: 13 };

    return Buffer.from(await wb.xlsx.writeBuffer());
  }
}
