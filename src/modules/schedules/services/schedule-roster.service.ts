import type { PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import { HttpError } from "@core/middlewares/error.middleware";
import { scopeOf, staffRoleKeys, withinScope, type UserPermissions } from "@core/permissions";
import {
  assertDateKey,
  localDateKey,
  resolveReportRange,
  resolveTimezoneWithConfig,
  resolveWeekStartWithConfig,
} from "@core/utils/timezone";
import type { AuditLogger } from "@modules/users/services/user.service";
import { loadScheduleAssignments, scheduleOn, type DayType } from "./schedule-assignments";
import { dateKeyOf, toUtcDate, weekdayOf } from "./workday-rules";
import type { RosterCopyWeekInput, RosterQueryInput, RosterSaveInput } from "../models/dto/schedule.dto";

/** Estados que otras áreas no deben ver (se devuelven como UNAVAILABLE). */
const PRIVATE_DAY_TYPES = new Set<DayType>(["VACATION", "PERMISSION_PAID", "PERMISSION_UNPAID", "SICK", "ABSENT"]);

type SysConfigReader = (key: string) => Promise<string | null>;

const addDays = (dayKey: string, days: number) => {
  const d = toUtcDate(dayKey);
  d.setUTCDate(d.getUTCDate() + days);
  return dateKeyOf(d);
};

/**
 * Rol semanal: turno por persona y fecha que sustituye a su horario base ese
 * día. La semana es la de nómina (misma que el reporte semanal) y no se puede
 * editar una vez cerrada la pre-nómina de esa semana.
 */
export class ScheduleRosterService {
  constructor(
    private readonly db: PrismaClient = prismaClient,
    private readonly sysConfig?: SysConfigReader,
    private readonly audit?: AuditLogger
  ) {}

  /**
   * Alcance de `permission` para el actor: `null` = todo el hotel; si no, el
   * departamento al que queda limitado (AREA). Sin actor (uso interno) = todo.
   * Con alcance NONE (o AREA sin departamento) responde 403.
   */
  scopeDepartment(actor: UserPermissions | undefined, permission: "schedules.view" | "schedules.manage"): string | null {
    if (!actor) return null;
    const scope = scopeOf(actor, permission);
    if (scope === "ALL") return null;
    if (scope === "AREA" && actor.departmentId) return actor.departmentId;
    throw new HttpError(403, "FORBIDDEN");
  }

  /** 403 si alguna persona (por su departamento) queda fuera del alcance del actor. */
  assertPeopleInScope(
    actor: UserPermissions | undefined,
    permission: "schedules.view" | "schedules.manage",
    people: { departmentId: string | null }[]
  ): void {
    if (!actor) return;
    const scope = scopeOf(actor, permission);
    if (people.some((p) => !withinScope(actor, scope, { departmentId: p.departmentId }))) {
      throw new HttpError(403, "FORBIDDEN");
    }
  }

  /** Los 7 días (`YYYY-MM-DD`) de la semana de nómina que contiene `dateKey`. */
  async weekDays(dateKey: string): Promise<string[]> {
    const key = assertDateKey(dateKey);
    const timezone = await resolveTimezoneWithConfig(undefined, this.sysConfig);
    const weekStart = await resolveWeekStartWithConfig(this.sysConfig);
    const range = resolveReportRange("WEEK", key, timezone, weekStart);
    const first = localDateKey(range.start, timezone);
    return Array.from({ length: 7 }, (_, i) => addDays(first, i));
  }

  /** Primer día de la semana de nómina de cada fecha, sin repetir. */
  private async weekStartsOf(dates: string[]): Promise<string[]> {
    const starts = new Set<string>();
    for (const date of new Set(dates)) starts.add((await this.weekDays(date))[0]);
    return [...starts];
  }

  /** 409 si alguna de las fechas cae en una semana con la pre-nómina cerrada. */
  async assertOpen(dates: string[]): Promise<void> {
    const starts = await this.weekStartsOf(dates);
    const closed = await this.db.payrollWeekClosure.findMany({
      where: { weekStart: { in: starts.map(toUtcDate) }, reopenedAt: null },
      select: { weekStart: true },
    });
    if (closed.length > 0) throw new HttpError(409, "PAYROLL_WEEK_CLOSED", { week: dateKeyOf(closed[0].weekStart) });
  }

  async query(input: RosterQueryInput, actor?: UserPermissions) {
    const days = await this.weekDays(input.weekDate);
    // El alcance va dentro del filtro: ningún `departmentId` pedido lo amplía.
    const scopeDept = this.scopeDepartment(actor, "schedules.view");
    if (scopeDept && input.departmentId && input.departmentId !== scopeDept) throw new HttpError(403, "FORBIDDEN");
    const departmentId = scopeDept ?? input.departmentId;
    const [closure, people] = await Promise.all([
      this.db.payrollWeekClosure.findUnique({ where: { weekStart: toUtcDate(days[0]) } }),
      this.db.user.findMany({
        where: {
          AND: [
            {
              role: { in: staffRoleKeys() },
              active: true,
              employeeNumber: { not: null },
            },
            ...(departmentId ? [{ departmentId }] : []),
          ],
        },
        select: { id: true, name: true, employeeNumber: true, department: { select: { id: true, name: true } } },
        orderBy: { name: "asc" },
      }),
    ]);
    const weekNotes = await this.db.scheduleRosterWeekNote.findMany({
      where: { weekStart: toUtcDate(days[0]), userId: { in: people.map((p) => p.id) } },
      select: { userId: true, text: true },
    });
    const weekNoteOf = new Map(weekNotes.map((n) => [n.userId, n.text]));
    const loaded = await loadScheduleAssignments(
      this.db,
      people.map((p) => p.id),
      { start: toUtcDate(days[0]), end: toUtcDate(addDays(days[6], 1)) }
    );

    // Privacidad: de las personas fuera del alcance de `schedules.manage` solo se ven turno y descanso.
    const manageScope = actor ? scopeOf(actor, "schedules.manage") : "ALL";
    const manageable = (departmentId: string | null) =>
      !actor || withinScope(actor, manageScope, { departmentId });

    return {
      days,
      closed: closure !== null && closure.reopenedAt === null,
      people: people.map((person) => {
        const editable = manageable(person.department?.id ?? null);
        let baseScheduleName: string | null = null;
        const cells = days.map((date) => {
          const entry = loaded.roster.find((r) => r.userId === person.id && dateKeyOf(r.date) === date);
          const base = scheduleOn({ assignments: loaded.assignments, roster: [] }, person.id, date);
          baseScheduleName = base?.name ?? baseScheduleName;
          const schedule = entry ? entry.schedule : base;
          if (!editable && entry && PRIVATE_DAY_TYPES.has(entry.dayType as DayType)) {
            return {
              date,
              source: "ROSTER" as const,
              scheduleId: null,
              scheduleName: null,
              restDay: false,
              dayType: "UNAVAILABLE" as const,
              note: null,
              startTime: null,
              endTime: null,
            };
          }
          if ((entry && entry.dayType !== "SHIFT") || !schedule) {
            // Descanso del rol, o sin horario base (NONE).
            return {
              date,
              source: entry ? ("ROSTER" as const) : ("NONE" as const),
              scheduleId: null,
              scheduleName: null,
              restDay: entry ? entry.dayType === "REST" : false,
              dayType: entry ? (entry.dayType as DayType) : null,
              note: editable ? (entry?.note ?? null) : null,
              startTime: null,
              endTime: null,
            };
          }
          const day = schedule.days.find((d) => d.weekday === weekdayOf(date));
          const rest = !day || day.restDay;
          return {
            date,
            source: entry ? ("ROSTER" as const) : ("BASE" as const),
            scheduleId: schedule.id,
            scheduleName: schedule.name,
            restDay: rest,
            dayType: entry ? (entry.dayType as DayType) : null,
            note: editable ? (entry?.note ?? null) : null,
            startTime: rest ? null : day.startTime,
            endTime: rest ? null : day.endTime,
          };
        });
        return {
          userId: person.id,
          employeeNumber: person.employeeNumber as string,
          name: person.name,
          departmentId: person.department?.id ?? null,
          departmentName: person.department?.name ?? null,
          baseScheduleName,
          weekNote: editable ? (weekNoteOf.get(person.id) ?? null) : null,
          /** ¿Cae dentro del alcance de `schedules.manage` de quien consulta? (si no, solo lectura) */
          editable,
          cells,
        };
      }),
    };
  }

  async save(actorId: string | undefined, input: RosterSaveInput, actor?: UserPermissions) {
    // Una sola instrucción por (persona, fecha): gana la última.
    const byKey = new Map<string, RosterSaveInput["entries"][number]>();
    for (const entry of input.entries) {
      assertDateKey(entry.date);
      const nonShift = entry.restDay === true || (entry.dayType !== undefined && entry.dayType !== "SHIFT");
      const chosen = [Boolean(entry.scheduleId), nonShift, entry.clear === true].filter(Boolean).length;
      if (chosen !== 1) throw new HttpError(400, "ROSTER_ENTRY_INVALID", { userId: entry.userId, date: entry.date });
      byKey.set(`${entry.userId}|${entry.date}`, entry);
    }
    const entries = [...byKey.values()];
    const weekNotes = input.weekNotes ?? [];

    await this.assertOpen([...entries.map((e) => e.date), ...weekNotes.map((n) => n.weekDate)]);

    const scheduleIds = [...new Set(entries.flatMap((e) => (e.scheduleId ? [e.scheduleId] : [])))];
    const userIds = [...new Set([...entries.map((e) => e.userId), ...weekNotes.map((n) => n.userId)])];
    const [schedules, users] = await Promise.all([
      this.db.schedule.findMany({ where: { id: { in: scheduleIds } }, select: { id: true, active: true } }),
      this.db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, departmentId: true } }),
    ]);
    if (users.length !== userIds.length) throw new HttpError(404, "USER_NOT_FOUND");
    this.assertPeopleInScope(actor, "schedules.manage", users);
    if (schedules.length !== scheduleIds.length) throw new HttpError(404, "SCHEDULE_NOT_FOUND");
    if (schedules.some((s) => !s.active)) throw new HttpError(400, "INVALID_SCHEDULE");

    let saved = 0;
    let cleared = 0;
    await this.db.$transaction(async (tx) => {
      for (const entry of entries) {
        const where = { userId_date: { userId: entry.userId, date: toUtcDate(entry.date) } };
        if (entry.clear) {
          const { count } = await tx.scheduleRosterEntry.deleteMany({
            where: { userId: entry.userId, date: toUtcDate(entry.date) },
          });
          cleared += count;
          continue;
        }
        const dayType: DayType = entry.scheduleId ? "SHIFT" : entry.restDay ? "REST" : (entry.dayType as DayType);
        const data = {
          scheduleId: dayType === "SHIFT" ? (entry.scheduleId ?? null) : null,
          dayType,
          restDay: dayType === "REST",
        };
        // La nota solo cambia si la entrada la trae (null/"" la borra); si no, se conserva.
        const note = entry.note === undefined ? undefined : entry.note?.trim() ? entry.note.trim() : null;
        await tx.scheduleRosterEntry.upsert({
          where,
          create: { userId: entry.userId, date: toUtcDate(entry.date), ...data, note: note ?? null, createdById: actorId ?? null },
          update: { ...data, ...(note !== undefined && { note }), createdById: actorId ?? null },
        });
        saved += 1;
      }
      for (const n of weekNotes) {
        await this.upsertWeekNote(tx, n.userId, (await this.weekDays(n.weekDate))[0], n.text, actorId);
      }
    });

    await this.audit?.({
      action: "SCHEDULE_ROSTER_UPDATED",
      entityType: "ScheduleRosterEntry",
      entityId: entries[0]?.date ?? "",
      userId: actorId,
      newState: { saved, cleared },
    });
    return { saved, cleared };
  }

  /** INCIDENCIAS de la semana: texto vacío la borra. */
  async upsertWeekNote(
    db: Pick<PrismaClient, "scheduleRosterWeekNote">,
    userId: string,
    weekStartKey: string,
    text: string,
    actorId: string | undefined
  ): Promise<void> {
    const weekStart = toUtcDate(weekStartKey);
    const clean = text.trim().slice(0, 500);
    if (!clean) {
      await db.scheduleRosterWeekNote.deleteMany({ where: { userId, weekStart } });
      return;
    }
    await db.scheduleRosterWeekNote.upsert({
      where: { userId_weekStart: { userId, weekStart } },
      create: { userId, weekStart, text: clean, createdById: actorId ?? null },
      update: { text: clean, createdById: actorId ?? null },
    });
  }

  /** Copia el rol de una semana a otra por posición del día (la de destino se sobrescribe). */
  async copyWeek(actorId: string | undefined, input: RosterCopyWeekInput, actor?: UserPermissions) {
    const from = await this.weekDays(input.fromWeekDate);
    const to = await this.weekDays(input.toWeekDate);
    await this.assertOpen(to);

    // El alcance va en el `AND` de la consulta: `userIds` no puede ampliarlo.
    const scopeDept = this.scopeDepartment(actor, "schedules.manage");
    if (input.userIds && scopeDept) {
      const people = await this.db.user.findMany({
        where: { id: { in: input.userIds } },
        select: { departmentId: true },
      });
      this.assertPeopleInScope(actor, "schedules.manage", people);
    }
    const sourceRows = await this.db.scheduleRosterEntry.findMany({
      where: {
        AND: [
          { date: { gte: toUtcDate(from[0]), lte: toUtcDate(from[6]) } },
          ...(input.userIds ? [{ userId: { in: input.userIds } }] : []),
          ...(scopeDept ? [{ user: { departmentId: scopeDept } }] : []),
        ],
      },
    });
    // Sin `userIds`, se sobrescriben las personas que tienen rol en la semana origen.
    const userIds = input.userIds ?? [...new Set(sourceRows.map((r) => r.userId))];

    const rows = sourceRows.map((r) => ({
      userId: r.userId,
      date: toUtcDate(to[from.indexOf(dateKeyOf(r.date))]),
      scheduleId: r.scheduleId,
      restDay: r.restDay,
      dayType: r.dayType,
      note: r.note,
      createdById: actorId ?? null,
    }));
    await this.db.$transaction([
      this.db.scheduleRosterEntry.deleteMany({
        where: { userId: { in: userIds }, date: { gte: toUtcDate(to[0]), lte: toUtcDate(to[6]) } },
      }),
      this.db.scheduleRosterEntry.createMany({ data: rows }),
    ]);

    await this.audit?.({
      action: "SCHEDULE_ROSTER_COPIED",
      entityType: "ScheduleRosterEntry",
      entityId: to[0],
      userId: actorId,
      newState: { from: from[0], to: to[0], copied: rows.length },
    });
    return { copied: rows.length };
  }
}
