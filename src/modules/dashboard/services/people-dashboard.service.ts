import type { PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import { localDateKey, resolveTimezoneWithConfig } from "@core/utils/timezone";
import { activeStaffWhere, personnelWhere, scopeOf, type UserPermissions } from "@core/permissions";
import type { EmployeeRecordsService } from "@modules/hr";
import type { WeeklyAttendanceReader } from "@modules/schedules/services/weekly-attendance-reports";

type SysConfigReader = (key: string) => Promise<string | null>;

const UPCOMING_DAYS = 7;
const MS_PER_DAY = 86_400_000;

/**
 * Estado de una persona hoy:
 * - `PRESENT` checó a tiempo · `LATE` checó con retardo
 * - `NOT_ARRIVED` ya pasó su hora de entrada y no ha checado (falta, si no llega)
 * - `NOT_YET` todavía no es su hora de entrada
 * - `REST` descanso · `NO_SCHEDULE` sin horario y sin checar
 * - `UNLINKED` sin vínculo al reloj (no hay forma de saber)
 */
const JUSTIFIED_TODAY = new Set<string>(["VACATION", "PERMISSION_PAID", "PERMISSION_UNPAID", "SICK"]);

export type TodayStatus = "PRESENT" | "LATE" | "NOT_ARRIVED" | "NOT_YET" | "REST" | "NO_SCHEDULE" | "UNLINKED" | "VACATION" | "PERMISSION_PAID" | "PERMISSION_UNPAID" | "SICK";

export interface TodayRow {
  userId: string;
  name: string;
  employeeNumber: string | null;
  departmentId: string | null;
  departmentName: string | null;
  status: TodayStatus;
  onSite: boolean;
  entryAt: string | null;
  exitAt: string | null;
  lateMin: number;
  shift: string | null;
  scheduledStartAt: string | null;
}

const monthDay = (d: Date) => d.toISOString().slice(5, 10);

/**
 * Tableros de personal (RH, gerencia, jefes de área, empleado): expedientes,
 * plantilla, asistencia de hoy, horas extra de la semana y pendientes de
 * configuración. Cada método lo expone un endpoint con su propio permiso; el
 * alcance del permiso (propio / área / todo) recorta los datos aquí.
 */
export class PeopleDashboardService {
  constructor(
    private readonly records: EmployeeRecordsService,
    private readonly weeklyAttendance: WeeklyAttendanceReader,
    private readonly db: PrismaClient = prismaClient,
    private readonly sysConfig?: SysConfigReader
  ) {}

  private async today() {
    const timezone = await resolveTimezoneWithConfig(undefined, this.sysConfig);
    return { timezone, date: localDateKey(new Date(), timezone) };
  }

  /** Expedientes incompletos (documentos obligatorios, otros documentos y datos personales). */
  hrRecords() {
    return this.records.gaps();
  }

  /** Plantilla: activos, altas y bajas del mes, cumpleaños y aniversarios de los próximos días. */
  async people(actor: UserPermissions) {
    const { timezone, date } = await this.today();
    const monthStart = new Date(`${date.slice(0, 8)}01T00:00:00.000Z`);
    const nextMonth = new Date(monthStart);
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
    const withDisciplinary = scopeOf(actor, "hr.disciplinary_reports") !== "NONE";

    const [active, hires, departures, people, disciplinary] = await Promise.all([
      this.db.user.count({ where: activeStaffWhere() }),
      this.db.user.count({ where: { AND: [personnelWhere()], hireDate: { gte: monthStart, lt: nextMonth } } }),
      this.db.user.count({ where: { AND: [personnelWhere()], deactivatedAt: { gte: monthStart, lt: nextMonth } } }),
      this.db.user.findMany({
        where: { AND: [personnelWhere()], active: true, OR: [{ birthDate: { not: null } }, { hireDate: { not: null } }] },
        select: { id: true, name: true, birthDate: true, hireDate: true, department: { select: { name: true } } },
      }),
      withDisciplinary
        ? this.db.disciplinaryReport.findMany({
            where: { incidentDate: { gte: monthStart, lt: nextMonth } },
            orderBy: { incidentDate: "desc" },
            select: { id: true, reason: true, incidentDate: true, user: { select: { id: true, name: true } } },
          })
        : Promise.resolve(null),
    ]);

    // Próximos días (hoy incluido) como "MM-DD" → fecha, para cumpleaños y aniversarios.
    const upcoming = new Map<string, string>();
    for (let i = 0; i < UPCOMING_DAYS; i++) {
      const d = new Date(Date.parse(`${date}T12:00:00.000Z`) + i * MS_PER_DAY);
      upcoming.set(monthDay(d), d.toISOString().slice(0, 10));
    }
    const year = Number(date.slice(0, 4));
    const birthdays = people
      .filter((p) => p.birthDate && upcoming.has(monthDay(p.birthDate)))
      .map((p) => ({ userId: p.id, name: p.name, departmentName: p.department?.name ?? null, date: upcoming.get(monthDay(p.birthDate!))! }))
      .sort((a, b) => a.date.localeCompare(b.date));
    const anniversaries = people
      .filter((p) => p.hireDate && upcoming.has(monthDay(p.hireDate)) && year - p.hireDate.getUTCFullYear() >= 1)
      .map((p) => ({
        userId: p.id,
        name: p.name,
        departmentName: p.department?.name ?? null,
        date: upcoming.get(monthDay(p.hireDate!))!,
        years: year - p.hireDate!.getUTCFullYear(),
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    return {
      date,
      timezone,
      active,
      hiresThisMonth: hires,
      departuresThisMonth: departures,
      birthdays,
      anniversaries,
      disciplinaryThisMonth: disciplinary
        ? {
            count: disciplinary.length,
            latest: disciplinary.slice(0, 5).map((r) => ({
              id: r.id,
              reason: r.reason,
              date: r.incidentDate.toISOString().slice(0, 10),
              userId: r.user.id,
              name: r.user.name,
            })),
          }
        : null,
    };
  }

  /**
   * Asistencia de hoy con el mismo cálculo del reporte semanal (Pre nómina):
   * quién checó, con retardo, quién no ha llegado y quién está en sitio.
   * Alcance de `attendance.view`: todo / su departamento / solo él.
   */
  async attendanceToday(actor: UserPermissions) {
    const { date, timezone } = await this.today();
    const scope = scopeOf(actor, "attendance.view");
    const ownOnly = scope === "OWN" || (scope === "AREA" && !actor.departmentId);
    const departmentId = scope === "ALL" ? undefined : actor.departmentId ?? undefined;
    const report = await this.weeklyAttendance.report({ date, departmentId });
    const now = Date.now();

    const rows: TodayRow[] = report.rows
      .filter((r) => !ownOnly || r.userId === actor.id)
      .map((r) => {
        const day = r.days.find((d) => d.date === date);
        const sessions = day?.sessions ?? [];
        const last = sessions[sessions.length - 1];
        let status: TodayStatus;
        const justified = day && JUSTIFIED_TODAY.has(day.status) && sessions.length === 0;
        // El estado del rol (vacaciones, permiso, incapacidad) se muestra tal cual, vinculado o no.
        if (justified) status = day.status as TodayStatus;
        else if (!r.linked) status = "UNLINKED";
        else if (sessions.length > 0) status = (day?.lateMin ?? 0) > 0 ? "LATE" : "PRESENT";
        else if (day?.status === "REST") status = "REST";
        else if (!day?.scheduledStartAt) status = "NO_SCHEDULE";
        else status = Date.parse(day.scheduledStartAt) < now ? "NOT_ARRIVED" : "NOT_YET";
        return {
          userId: r.userId,
          name: r.name,
          employeeNumber: r.employeeNumber,
          departmentId: r.departmentId,
          departmentName: r.departmentName,
          status,
          onSite: last?.onSite === true,
          entryAt: day?.entryAt ?? null,
          exitAt: day?.exitAt ?? null,
          lateMin: day?.lateMin ?? 0,
          shift: day?.shift ?? null,
          scheduledStartAt: day?.scheduledStartAt ?? null,
        };
      });

    const counts = Object.fromEntries(
      (["PRESENT", "LATE", "NOT_ARRIVED", "NOT_YET", "REST", "NO_SCHEDULE", "UNLINKED", "VACATION", "PERMISSION_PAID", "PERMISSION_UNPAID", "SICK"] as TodayStatus[]).map((s) => [
        s,
        rows.filter((r) => r.status === s).length,
      ])
    ) as Record<TodayStatus, number>;

    return {
      date,
      timezone,
      scope,
      counts: { ...counts, onSite: rows.filter((r) => r.onSite).length, people: rows.length },
      rows,
    };
  }

  /** Horas extra de la semana en curso: calculadas, aprobadas y no aprobadas, y quién tiene más pendiente. */
  async overtimeWeek() {
    const { date } = await this.today();
    const report = await this.weeklyAttendance.report({ date });
    const { summary } = report;
    // `topPending` se recorta para la lista; `pendingPeople` es el total real
    // (el pie del indicador no debe contar solo los que entran en la lista).
    const pending = report.rows.filter((r) => r.totals.pendingExtraMin > 0);
    return {
      range: report.range,
      extraMin: summary.extraMin,
      approvedExtraMin: summary.approvedExtraMin,
      pendingExtraMin: summary.pendingExtraMin,
      rejectedExtraMin: summary.rejectedExtraMin,
      // Mismo conteo que la pantalla de Tiempo extra: un día de una persona = una solicitud.
      pendingDays: report.rows.reduce((acc, r) => acc + r.days.filter((d) => d.approval === "PENDING").length, 0),
      pendingPeople: pending.length,
      topPending: pending
        .sort((a, b) => b.totals.pendingExtraMin - a.totals.pendingExtraMin)
        .slice(0, 8)
        .map((r) => ({ userId: r.userId, name: r.name, departmentName: r.departmentName, pendingExtraMin: r.totals.pendingExtraMin })),
    };
  }

  /** Lo que impide calcular bien la asistencia: checadas sin vínculo, personal sin reloj o sin horario. */
  async setupGaps() {
    const { date } = await this.today();
    const today = new Date(`${date}T00:00:00.000Z`);
    // Mismo universo que «Empleados del reloj»: todos los números que checaron,
    // no solo los de los últimos 30 días, para que las dos pantallas coincidan.
    const [clockNumbers, linked, withoutClock, withoutSchedule] = await Promise.all([
      this.db.timeClockPunch.findMany({ distinct: ["employeeNumber"], select: { employeeNumber: true } }),
      this.db.timeClockEmployee.findMany({ select: { employeeNumber: true } }),
      this.db.user.count({ where: { AND: [activeStaffWhere()], timeClockEmployees: { none: {} } } }),
      this.db.user.count({
        where: {
          AND: [activeStaffWhere()],
          scheduleAssignments: { none: { validFrom: { lte: today }, OR: [{ validTo: null }, { validTo: { gte: today } }] } },
        },
      }),
    ]);
    const linkedSet = new Set(linked.map((l) => l.employeeNumber));
    return {
      unlinkedClockNumbers: clockNumbers.filter((c) => !linkedSet.has(c.employeeNumber)).length,
      personalWithoutClock: withoutClock,
      personalWithoutSchedule: withoutSchedule,
    };
  }
}
