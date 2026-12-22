import { Prisma, type PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import {
  assertDateKey,
  resolveReportRange,
  resolveTimezoneWithConfig,
  resolveWeekStartWithConfig,
} from "@core/utils/timezone";
import { filterWeeklyReport, type WeeklyAttendanceParams } from "./weekly-attendance.service";
import type { WeeklyAttendanceReport } from "../models/entity/schedule.entity";

type SysConfigReader = (key: string) => Promise<string | null>;

/** Lo que necesitan las pantallas: el reporte de una semana, venga guardado o recién calculado. */
export interface WeeklyAttendanceReader {
  report(params: WeeklyAttendanceParams): Promise<WeeklyAttendanceReport>;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MS_PER_MINUTE = 60 * 1000;
/** Igual que el emparejamiento del reloj: lee 3 días antes y 1 después de la semana. */
const PUNCHES_BEFORE_MS = 3 * MS_PER_DAY;
const PUNCHES_AFTER_MS = MS_PER_DAY;
/** Una entrada abierta deja de estar «en sitio» horas después: hasta entonces la hora actual cuenta. */
const SETTLED_AFTER_MS = 2 * MS_PER_DAY;
const MAX_WEEKS = 8;

/**
 * Reporte semanal ya calculado. Guarda la semana completa y de ahí saca cada
 * departamento o búsqueda, así que todas las pantallas comparten un cálculo.
 *
 * Se rehace cuando cambia algún dato que lo alimenta. La huella se lee de la
 * base (`xmin` cambia con cada escritura confirmada), antes de calcular: no
 * depende de que cada módulo avise y nunca devuelve algo anterior al último
 * cambio guardado. La semana en curso además se rehace cada minuto, porque las
 * faltas de hoy dependen de la hora.
 */
export class WeeklyAttendanceReports implements WeeklyAttendanceReader {
  private readonly weeks = new Map<string, { version: string; report: Promise<WeeklyAttendanceReport> }>();

  constructor(
    private readonly compute: (date: string) => Promise<WeeklyAttendanceReport>,
    private readonly db: PrismaClient = prismaClient,
    private readonly sysConfig?: SysConfigReader,
    private readonly clock: () => number = Date.now
  ) {}

  async report(params: WeeklyAttendanceParams): Promise<WeeklyAttendanceReport> {
    const date = assertDateKey(params.date, "INVALID_REPORT_DATE");
    const timezone = await resolveTimezoneWithConfig(undefined, this.sysConfig);
    const range = resolveReportRange("WEEK", date, timezone, await resolveWeekStartWithConfig(this.sysConfig));
    const now = this.clock();
    const minute = now < range.end.getTime() + SETTLED_AFTER_MS ? Math.floor(now / MS_PER_MINUTE) : "settled";
    const version = `${minute}|${await this.fingerprint(range)}`;

    const week = `${range.start.toISOString()}|${timezone}`;
    let entry = this.weeks.get(week);
    if (entry?.version !== version) {
      const fresh = { version, report: this.compute(date) };
      entry = fresh;
      this.weeks.delete(week);
      this.weeks.set(week, fresh);
      if (this.weeks.size > MAX_WEEKS) this.weeks.delete(this.weeks.keys().next().value as string);
      // Un cálculo fallido no se guarda: el siguiente intento lo repite.
      fresh.report.catch(() => {
        if (this.weeks.get(week) === fresh) this.weeks.delete(week);
      });
    }
    return filterWeeklyReport(await entry.report, params);
  }

  /** Huella de todo lo que lee el cálculo. Si el cálculo lee una tabla más, va aquí. */
  private async fingerprint(range: { start: Date; end: Date }): Promise<string> {
    const from = new Date(range.start.getTime() - PUNCHES_BEFORE_MS);
    const to = new Date(range.end.getTime() + PUNCHES_AFTER_MS);
    const mark = Prisma.sql`concat(count(*), ':', sum(xmin::text::bigint), ':', max(xmin::text::bigint))`;
    const [row] = await this.db.$queryRaw<{ version: string }[]>`
      SELECT concat_ws('|',
        (SELECT ${mark} FROM "time_clock_punches" WHERE "occurredAt" >= ${from} AND "occurredAt" < ${to}),
        (SELECT ${mark} FROM "overtime_approvals" WHERE "date" >= ${from} AND "date" < ${to}),
        (SELECT ${mark} FROM "schedule_roster_entries" WHERE "date" >= ${from} AND "date" < ${to}),
        (SELECT ${mark} FROM "schedule_assignments"),
        (SELECT ${mark} FROM "schedules"),
        (SELECT ${mark} FROM "schedule_days"),
        (SELECT ${mark} FROM "users"),
        (SELECT ${mark} FROM "time_clock_employees"),
        (SELECT ${mark} FROM "departments"),
        (SELECT ${mark} FROM "subareas"),
        (SELECT ${mark} FROM "roles"),
        (SELECT ${mark} FROM "sys_config"),
        -- Sin xmin: la sincronización toca estas filas a cada rato y solo importa esto.
        (SELECT string_agg("serialNumber", ',' ORDER BY "serialNumber") FROM "time_clocks" WHERE NOT "countsAttendance")
      ) AS version`;
    return row.version;
  }
}
