import type { PrismaClient } from "@prisma/client";
import type { MuelleActor } from "../models/entity/muelle.entity";
import { isAreaApprover } from "./muelle-flow";
import type { MuelleCalendarService, MuelleCalendarEventRow } from "./muelle-calendar.service";
import type { MuelleSurveysService, MuelleSurveyRow } from "./muelle-surveys.service";

export interface MuelleBirthdayRow {
  id: string;
  name: string;
  departmentName: string | null;
  /** Día del mes (1..31). */
  day: number;
}

export interface MuelleDirectoryRow {
  id: string;
  name: string;
  jobTitle: string | null;
  departmentName: string | null;
  birthMonthDay: string | null;
}

export interface MuelleHomeExtras {
  upcomingEvents: MuelleCalendarEventRow[];
  birthdays: MuelleBirthdayRow[];
  surveysPending: MuelleSurveyRow[];
  /** Mi cumpleaños (MM-DD) o null. */
  myBirthday: string | null;
  /** "Por recibir": órdenes compradas que el área todavía no confirma. */
  toReceive: { count: number; items: { id: string; folio: string; supplier: string | null; total: number }[] };
}

/** Datos v3 del portal de inicio: eventos, cumpleaños del mes, encuestas y compras por recibir. */
export class MuelleHomeService {
  constructor(
    private readonly db: PrismaClient,
    private readonly calendar: MuelleCalendarService,
    private readonly surveys: MuelleSurveysService
  ) {}

  async extras(actor: MuelleActor): Promise<MuelleHomeExtras> {
    const [upcomingEvents, birthdays, surveys, toReceive, me] = await Promise.all([
      this.calendar.upcoming(actor, 5),
      this.birthdaysThisMonth(),
      this.surveys.list(actor),
      this.toReceive(actor),
      this.db.user.findUnique({ where: { id: actor.id }, select: { birthMonthDay: true } }),
    ]);
    return {
      upcomingEvents,
      birthdays,
      surveysPending: surveys.filter((survey) => survey.status === "open" && !survey.answered),
      myBirthday: me?.birthMonthDay ?? null,
      toReceive,
    };
  }

  /** Directorio de personas activas (v3): nombre, área, puesto y cumpleaños (MM-DD). */
  async directory(query?: string): Promise<MuelleDirectoryRow[]> {
    const q = query?.trim();
    const rows = await this.db.user.findMany({
      where: {
        active: true,
        ...(q
          ? {
              OR: [
                { name: { contains: q, mode: "insensitive" } },
                { department: { name: { contains: q, mode: "insensitive" } } },
                { jobTitle: { contains: q, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      select: { id: true, name: true, jobTitle: true, birthMonthDay: true, department: { select: { name: true } } },
      orderBy: { name: "asc" },
      take: 500,
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      jobTitle: row.jobTitle,
      departmentName: row.department?.name ?? null,
      birthMonthDay: row.birthMonthDay,
    }));
  }

  /** Cumpleaños de personas activas cuyo `birthMonthDay` cae en el mes actual. */
  async birthdaysThisMonth(now = new Date()): Promise<MuelleBirthdayRow[]> {
    const prefix = `${String(now.getMonth() + 1).padStart(2, "0")}-`;
    const rows = await this.db.user.findMany({
      where: { active: true, birthMonthDay: { startsWith: prefix } },
      select: { id: true, name: true, birthMonthDay: true, department: { select: { name: true } } },
      take: 300,
    });
    return rows
      .map((row) => ({
        id: row.id,
        name: row.name,
        departmentName: row.department?.name ?? null,
        day: Number(row.birthMonthDay!.slice(3)),
      }))
      .sort((a, b) => a.day - b.day || a.name.localeCompare(b.name));
  }

  private async toReceive(actor: MuelleActor) {
    const scope = isAreaApprover(actor) && actor.departmentId
      ? { OR: [{ requesterId: actor.id }, { departmentId: actor.departmentId }] }
      : { requesterId: actor.id };
    const where = { AND: [scope, { status: "fulfilled" }] };
    const [count, items] = await Promise.all([
      this.db.muellePurchaseOrder.count({ where }),
      this.db.muellePurchaseOrder.findMany({
        where,
        select: { id: true, folio: true, supplier: true, total: true },
        orderBy: { updatedAt: "desc" },
        take: 5,
      }),
    ]);
    return {
      count,
      items: items.map((item) => ({ id: item.id, folio: item.folio, supplier: item.supplier, total: Number(item.total) })),
    };
  }
}
