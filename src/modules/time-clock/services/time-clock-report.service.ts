import { Prisma, type PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import { activeStaffWhere, isActiveStaff } from "@core/permissions";
import { HttpError } from "@core/middlewares/error.middleware";
import { ci, paginatedTable, type ITDataTableFetchParams, type TableFilters } from "@core/utils/table";
import {
  assertDateKey,
  isReportPeriod,
  localDateKey,
  resolveReportRange,
  resolveTimezoneWithConfig,
  resolveWeekStartWithConfig,
} from "@core/utils/timezone";
import type {
  AccessIncidentCode,
  AccessReportPerson,
  AccessReportRange as ReportRange,
  AccessReportSession,
  AccessReportSessions,
  AccessReportSummary,
} from "@modules/access/models/entity/access.entity";
import { filterSessionRows } from "@modules/access/services/session-row-filters";
import {
  DUPLICATE_MINUTES_CONFIG_KEY,
  buildTimeline,
  resolveDuplicateMs,
  type Jornada,
} from "./time-clock-timeline";
import type {
  TimeClockReportResult,
  TimeClockReportSessionRow,
} from "../models/entity/time-clock.entity";

type SysConfigReader = (key: string) => Promise<string | null>;

/** Días previos que se leen para no empezar a emparejar a media jornada. */
const LOOKBACK_DAYS = 3;

/**
 * Ventana de checadas repetidas: dos checadas del mismo empleado con menos de
 * esto entre sí son la misma (`sys_config.TIME_CLOCK_DUPLICATE_MINUTES`, por
 * defecto 2 min, de 0 a 30). Así una checada repetida nunca se vuelve una
 * salida de minutos.
 */
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MS_PER_MINUTE = 60 * 1000;

const universeSelect = {
  id: true,
  name: true,
  employeeNumber: true,
  jobTitle: true,
  active: true,
  role: true,
  payrollType: true,
  department: { select: { id: true, name: true } },
} as const;

/** Persona del reporte: un usuario vinculado o un empleado del reloj sin vincular. */
interface Person extends AccessReportPerson {
  linked: boolean;
  /** Números del reloj de la persona (un usuario puede tener más de uno). */
  clockNumbers: string[];
}

/**
 * Entradas/salidas a partir de las checadas de los relojes, con el MISMO
 * contrato que el reporte de acceso (`/access/report`): una fila por sesión y un
 * resumen por persona. La relación con los usuarios es por número de empleado
 * del reloj vía `checador_empleados`; quien checa sin estar vinculado sale
 * igual, con el nombre del reloj y `vinculado: false`.
 *
 * Las checadas de todos los relojes de asistencia se juntan por persona: se
 * puede entrar por uno y salir por otro. Los relojes marcados sin asistencia
 * (puertas de oficina, que se checan varias veces por turno) no cuentan.
 */
export class TimeClockReportService {
  constructor(
    private readonly db: PrismaClient = prismaClient,
    private readonly sysConfig?: SysConfigReader
  ) {}

  async report(params: ITDataTableFetchParams) {
    const { rows, summary } = await this.compute(params);
    const from = (params.page - 1) * params.limit;
    return { ...paginatedTable(params, rows.slice(from, from + params.limit), rows.length), summary };
  }

  async reportExport(params: ITDataTableFetchParams) {
    const { rows, summary } = await this.compute(params);
    return { data: rows, total: rows.length, summary };
  }

  /** Universo y sesiones del periodo, sin filtros de columna: la base de la vista por persona. */
  async sessions(params: ITDataTableFetchParams): Promise<AccessReportSessions> {
    const { rows, people, range } = await this.compute(params);
    return { people, rows, range };
  }

  // ── Cálculo ────────────────────────────────────────────────────────────────

  private async compute(
    params: ITDataTableFetchParams
  ): Promise<TimeClockReportResult & { people: Person[]; range: ReportRange }> {
    const { filters } = params;
    const widen = filters.widen === true || filters.widen === "true";
    const range = await this.resolveRange(filters);
    const includeInactive = filters.includeInactive === true || filters.includeInactive === "true";
    // `withAccess`: también cuentan los escaneos del QR del guardia (Bitácora). Solo
    // lo piden los reportes de entradas/salidas; pre nómina y horas extra no.
    const withAccess = filters.withAccess === true || filters.withAccess === "true";
    const fromAttendance = await this.onlyAttendanceClocks();
    const universe = await this.universe(range, includeInactive, fromAttendance);
    if (withAccess) await this.addAccessPeople(universe, range);
    // `wholeStaff`: la vista por persona lista a toda la plantilla, también a quien no tiene reloj.
    if (filters.wholeStaff === true) await this.addStaffWithoutClock(universe);
    const people = this.filter(universe, filters);

    const numbers = people.flatMap((p) => p.clockNumbers);
    const punches =
      numbers.length === 0
        ? []
        : await this.db.timeClockPunch.findMany({
            where: {
              ...fromAttendance,
              employeeNumber: { in: numbers },
              // `OTRO` no es una checada válida (p. ej. minor 104, intento fallido).
              method: { not: "OTHER" },
              occurredAt: {
                gte: new Date(range.start.getTime() - LOOKBACK_DAYS * MS_PER_DAY),
                // Un turno nocturno cierra después del fin del periodo.
                lt: new Date(range.end.getTime() + MS_PER_DAY),
              },
            },
            orderBy: [{ occurredAt: "asc" }, { serialNo: "asc" }],
            select: { employeeNumber: true, occurredAt: true },
          });

    const scans = withAccess
      ? await this.accessScans(
          people.filter((p) => p.linked).map((p) => p.id),
          new Date(range.start.getTime() - LOOKBACK_DAYS * MS_PER_DAY),
          new Date(range.end.getTime() + MS_PER_DAY)
        )
      : new Map<string, Date[]>();

    const byNumber = new Map<string, Date[]>();
    for (const c of punches) {
      const list = byNumber.get(c.employeeNumber);
      if (list) list.push(c.occurredAt);
      else byNumber.set(c.employeeNumber, [c.occurredAt]);
    }

    const duplicateMs = resolveDuplicateMs(
      this.sysConfig ? await this.sysConfig(DUPLICATE_MINUTES_CONFIG_KEY) : null
    );
    const rows: TimeClockReportSessionRow[] = [];
    const totals = { withRecords: 0, inSite: 0, minutes: 0, incidents: 0 };
    for (const person of people) {
      // Reloj y QR van a la misma línea de tiempo: el tipo del QR (entrada/salida)
      // se ignora y todo se alterna por orden, igual que las checadas del reloj.
      const instants = [...person.clockNumbers.flatMap((n) => byNumber.get(n) ?? []), ...(scans.get(person.id) ?? [])]
        .sort((a, b) => a.getTime() - b.getTime());
      const matched = this.match(person.id, instants, duplicateMs, range);
      const sessions = matched.filter((s) => this.inWindow(s, range));

      // `widen`: el consumidor (alineación al horario) necesita también las sesiones
      // vecinas al periodo y las filtra él; el resumen sigue contando solo el periodo.
      (widen ? matched : sessions).forEach((s, i) => rows.push(this.row(person, s, i, range)));
      const incidents = new Set(sessions.map((s) => s.incident).filter((i): i is AccessIncidentCode => i !== null));
      if (sessions.length > 0) totals.withRecords += 1;
      if (sessions.some((s) => s.onSite)) totals.inSite += 1;
      totals.minutes += sessions.reduce((acc, s) => acc + s.workedMinutes, 0);
      totals.incidents += incidents.size;
    }

    const summary: AccessReportSummary = {
      peopleTotal: people.length,
      peopleWithRecords: totals.withRecords,
      peopleWithoutRecords: people.length - totals.withRecords,
      peopleInside: totals.inSite,
      totalWorkedMinutes: totals.minutes,
      totalIncidents: totals.incidents,
      range: {
        start: range.start.toISOString(),
        end: range.end.toISOString(),
        timezone: range.timezone,
        period: range.period,
      },
    };
    return { rows: this.sort(filterSessionRows(rows, filters), params.sort), summary, people, range };
  }

  /** Resuelve `[start, end)` igual que el reporte de acceso (o lanza 400). */
  private async resolveRange(filters: TableFilters): Promise<ReportRange> {
    const period = filters.period;
    if (!isReportPeriod(period)) throw new HttpError(400, "INVALID_REPORT_PERIOD");
    const dateKey = assertDateKey(filters.date, "INVALID_REPORT_DATE");
    const explicitTz = typeof filters.tz === "string" && filters.tz !== "" ? filters.tz : undefined;
    const timezone = await resolveTimezoneWithConfig(explicitTz, this.sysConfig);
    const { start, end } = resolveReportRange(
      period,
      dateKey,
      timezone,
      await resolveWeekStartWithConfig(this.sysConfig)
    );
    return { start, end, timezone, period };
  }

  /**
   * Filtro de checadas que cuentan para entradas/salidas: todas menos las de
   * relojes marcados sin asistencia (una serie sin registro sí cuenta).
   */
  private async onlyAttendanceClocks(): Promise<Prisma.TimeClockPunchWhereInput> {
    const doors = await this.db.timeClock.findMany({
      where: { countsAttendance: false },
      select: { serialNumber: true },
    });
    return doors.length > 0
      ? { clockSerial: { notIn: doors.map((r) => r.serialNumber) } }
      : {};
  }

  /**
   * Universo = usuarios vinculados (activos, o todos con `includeInactive`, o
   * cualquiera que haya checado en el periodo) ∪ empleados del reloj sin
   * vincular que checaron en el periodo.
   */
  private async universe(
    range: ReportRange,
    includeInactive: boolean,
    fromAttendance: Prisma.TimeClockPunchWhereInput
  ): Promise<Person[]> {
    const [links, inPeriod] = await Promise.all([
      this.db.timeClockEmployee.findMany({
        select: { employeeNumber: true, user: { select: universeSelect } },
      }),
      this.db.timeClockPunch.groupBy({
        by: ["employeeNumber"],
        where: { ...fromAttendance, method: { not: "OTHER" }, occurredAt: { gte: range.start, lt: range.end } },
      }),
    ]);
    const punched = new Set(inPeriod.map((c) => c.employeeNumber));

    const byUser = new Map<string, Person>();
    for (const { employeeNumber, user } of links) {
      const person = byUser.get(user.id) ?? {
        id: user.id,
        name: user.name,
        employeeNumber: user.employeeNumber,
        jobTitle: user.jobTitle,
        department: user.department,
        active: user.active,
        staff: isActiveStaff(user),
        linked: true,
        clockNumbers: [],
      };
      person.clockNumbers.push(employeeNumber);
      byUser.set(user.id, person);
    }
    const linkedCount = [...byUser.values()].filter(
      (p) => p.active || includeInactive || p.clockNumbers.some((n) => punched.has(n))
    );

    const withLink = new Set(links.map((v) => v.employeeNumber));
    const withoutLink = [...punched].filter((n) => !withLink.has(n));
    const names = await this.clockNames(withoutLink);
    const fromClock: Person[] = withoutLink.map((n) => ({
      id: `reloj:${n}`,
      name: names.get(n) ?? n,
      employeeNumber: n,
      jobTitle: null,
      department: null,
      active: true,
      linked: false,
      clockNumbers: [n],
    }));

    return [...linkedCount, ...fromClock];
  }

  /**
   * Agrega al universo a quien se registró con el QR del guardia en el periodo
   * aunque no esté vinculado a un reloj (mismo trato que un vinculado).
   */
  private async addAccessPeople(universe: Person[], range: ReportRange): Promise<void> {
    const known = new Set(universe.map((p) => p.id));
    const scanned = await this.db.accessEvent.findMany({
      where: { voidedAt: null, occurredAt: { gte: range.start, lt: range.end } },
      distinct: ["employeeId"],
      select: { employeeId: true },
    });
    const missing = scanned.map((e) => e.employeeId).filter((id) => !known.has(id));
    if (missing.length === 0) return;
    const users = await this.db.user.findMany({ where: { id: { in: missing } }, select: universeSelect });
    for (const user of users) {
      universe.push({ ...user, linked: true, clockNumbers: [] });
    }
  }

  /** Plantilla activa sin número en el reloj, para que el total de personas sea el de Personal. */
  private async addStaffWithoutClock(universe: Person[]): Promise<void> {
    const known = new Set(universe.map((p) => p.id));
    const staff = await this.db.user.findMany({
      where: { AND: [activeStaffWhere(), { timeClockEmployees: { none: {} } }] },
      select: universeSelect,
    });
    for (const user of staff) {
      if (known.has(user.id)) continue;
      universe.push({ ...user, linked: true, staff: true, hasClock: false, clockNumbers: [] });
    }
  }

  /** Instantes de los escaneos QR no anulados de `[from, to)`, por usuario. */
  private async accessScans(userIds: string[], from: Date, to: Date): Promise<Map<string, Date[]>> {
    const byUser = new Map<string, Date[]>();
    if (userIds.length === 0) return byUser;
    const events = await this.db.accessEvent.findMany({
      where: { employeeId: { in: userIds }, voidedAt: null, occurredAt: { gte: from, lt: to } },
      select: { employeeId: true, occurredAt: true },
    });
    for (const e of events) byUser.set(e.employeeId, [...(byUser.get(e.employeeId) ?? []), e.occurredAt]);
    return byUser;
  }

  /** Nombre más reciente de cada número en el reloj. */
  private async clockNames(numbers: string[]): Promise<Map<string, string>> {
    if (numbers.length === 0) return new Map();
    const rows = await this.db.$queryRaw<{ employeeNumber: string; name: string }[]>`
      SELECT "employeeNumber", (array_agg("name" ORDER BY "occurredAt" DESC))[1] AS "name"
      FROM "time_clock_punches"
      WHERE "employeeNumber" IN (${Prisma.join(numbers)})
      GROUP BY "employeeNumber"`;
    return new Map(rows.map((f) => [f.employeeNumber, f.name]));
  }

  private filter(people: Person[], filters: TableFilters): Person[] {
    const employeeId = typeof filters.employeeId === "string" ? filters.employeeId : undefined;
    const departmentId = typeof filters.departmentId === "string" ? filters.departmentId : undefined;
    const q = ci(filters.q)?.contains.toLowerCase();

    return people.filter((p) => {
      if (employeeId && p.id !== employeeId) return false;
      if (departmentId && p.department?.id !== departmentId) return false;
      if (q) {
        const text = [p.name, p.employeeNumber, ...p.clockNumbers].filter(Boolean).join(" ").toLowerCase();
        if (!text.includes(q)) return false;
      }
      return true;
    });
  }

  /**
   * El reloj no dice si una checada es entrada o salida, y en las puertas de
   * oficina la gente checa varias veces por turno. Por eso cada jornada toma la
   * primera checada como entrada y la última antes del tope como salida; las de
   * en medio alternan salida/regreso (solo informativo: no cambian lo trabajado
   * ni el tiempo extra). La siguiente checada después del tope abre otra
   * jornada. Una entrada sola de hace menos del tope es `OPEN_ENTRY` (en sitio);
   * si ya pasó el tope, `ENTRY_WITHOUT_EXIT`. No hay `EXIT_WITHOUT_ENTRY`: sin
   * tipo, la primera checada siempre es entrada.
   */
  private match(id: string, instants: Date[], duplicateMs: number, range: ReportRange): AccessReportSession[] {
    return buildTimeline(instants, duplicateMs).map((j) => this.session(id, j, range.timezone));
  }

  private session(employeeId: string, j: Jornada, tz: string): AccessReportSession {
    const { entryAt, exitAt } = j;
    const workedMinutes = exitAt ? Math.round((exitAt.getTime() - entryAt.getTime()) / MS_PER_MINUTE) : 0;
    const crossesMidnight = Boolean(exitAt && localDateKey(entryAt, tz) !== localDateKey(exitAt, tz));
    return {
      employeeId,
      entryAt,
      exitAt,
      workedMinutes,
      incident: j.incident,
      crossesMidnight,
      punches: j.punches,
      outings: j.outings,
      awayMinutes: j.awayMinutes,
      incompleteSequence: j.incompleteSequence,
      onSite: j.onSite,
    };
  }

  /** Se atribuye al día local de la entrada (como el reporte de acceso). */
  private inWindow(session: AccessReportSession, range: ReportRange): boolean {
    const anchor = session.entryAt ?? session.exitAt;
    return anchor !== null && anchor >= range.start && anchor < range.end;
  }

  private row(
    person: Person,
    session: AccessReportSession,
    index: number,
    range: ReportRange
  ): TimeClockReportSessionRow {
    const anchor = session.entryAt ?? session.exitAt;
    return {
      id: `${person.id}-${anchor?.getTime() ?? 0}-${index}`,
      employeeId: person.id,
      employeeName: person.name,
      employeeNumber: person.employeeNumber,
      jobTitle: person.jobTitle,
      departmentId: person.department?.id ?? null,
      departmentName: person.department?.name ?? null,
      active: person.active,
      date: anchor ? localDateKey(anchor, range.timezone) : "",
      entryAt: session.entryAt?.toISOString() ?? null,
      exitAt: session.exitAt?.toISOString() ?? null,
      workedMinutes: session.workedMinutes,
      incident: session.incident,
      crossesMidnight: session.crossesMidnight,
      punches: session.punches?.map((p) => p.toISOString()),
      outings: session.outings?.map((o) => ({
        exitAt: o.exitAt.toISOString(),
        returnAt: o.returnAt?.toISOString() ?? null,
      })),
      awayMinutes: session.awayMinutes,
      incompleteSequence: session.incompleteSequence,
      onSite: session.onSite,
      linked: person.linked,
    };
  }

  /** Mismas llaves de orden que el reporte de acceso. */
  private sort(
    rows: TimeClockReportSessionRow[],
    sort: ITDataTableFetchParams["sort"]
  ): TimeClockReportSessionRow[] {
    const sorters: Record<string, (a: TimeClockReportSessionRow, b: TimeClockReportSessionRow) => number> = {
      employeeName: (a, b) => a.employeeName.localeCompare(b.employeeName),
      employeeNumber: (a, b) => (a.employeeNumber ?? "").localeCompare(b.employeeNumber ?? ""),
      departmentName: (a, b) => (a.departmentName ?? "").localeCompare(b.departmentName ?? ""),
      jobTitle: (a, b) => (a.jobTitle ?? "").localeCompare(b.jobTitle ?? ""),
      date: (a, b) => a.date.localeCompare(b.date),
      day: (a, b) => a.date.localeCompare(b.date),
      employeeId: (a, b) => a.employeeName.localeCompare(b.employeeName),
      departmentId: (a, b) => (a.departmentName ?? "").localeCompare(b.departmentName ?? ""),
      entryAt: (a, b) => (a.entryAt ?? "").localeCompare(b.entryAt ?? ""),
      exitAt: (a, b) => (a.exitAt ?? "").localeCompare(b.exitAt ?? ""),
      workedMinutes: (a, b) => a.workedMinutes - b.workedMinutes,
      incident: (a, b) => (a.incident ?? "").localeCompare(b.incident ?? ""),
    };
    const fallback = (a: TimeClockReportSessionRow, b: TimeClockReportSessionRow): number =>
      a.employeeName.localeCompare(b.employeeName) || (a.entryAt ?? "").localeCompare(b.entryAt ?? "");

    const comparator = (sort ? sorters[sort.key] : undefined) ?? fallback;
    const sorted = [...rows].sort(comparator);
    return sort?.direction === "desc" ? sorted.reverse() : sorted;
  }
}

/**
 * Reporte de entradas/salidas con las checadas del reloj Y los escaneos del QR
 * del guardia en una sola línea de tiempo (Bitácora → Reporte de entradas y
 * salidas). Mismo contrato que `/access/report`.
 */
export const withAccessScans = (report: TimeClockReportService) => {
  const combined = (params: ITDataTableFetchParams): ITDataTableFetchParams => ({
    ...params,
    filters: { ...params.filters, withAccess: true },
  });
  return {
    report: (params: ITDataTableFetchParams) => report.report(combined(params)),
    reportExport: (params: ITDataTableFetchParams) => report.reportExport(combined(params)),
    sessions: (params: ITDataTableFetchParams) => report.sessions(combined(params)),
  };
};
