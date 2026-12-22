import type { Prisma, PrismaClient } from "@prisma/client";
import { isActiveStaff } from "@core/permissions";
import { HttpError } from "@core/middlewares/error.middleware";
import type { MuelleContactInput } from "../models/dto/muelle-v3.dto";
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
  departmentId: string | null;
  departmentName: string | null;
  birthMonthDay: string | null;
  phoneExtension: string | null;
  /** Celular del hotel; el personal nunca se publica. */
  workPhone: string | null;
  workEmail: string | null;
  contactUpdatedAt: Date | null;
  canEdit: boolean;
  /** De la plantilla activa; `false` = externo o cuenta de sistema (no suma al total). */
  isStaff: boolean;
}

/** Cada quien edita su contacto; RH y el admin de Muelle, el de cualquiera. */
export const canEditContact = (actor: MuelleActor, userId: string): boolean =>
  actor.id === userId || actor.isHr || actor.isAdmin;

const DIRECTORY_SELECT = {
  id: true,
  name: true,
  middleName: true,
  paternalSurname: true,
  maternalSurname: true,
  role: true,
  employeeNumber: true,
  payrollType: true,
  jobTitle: true,
  departmentId: true,
  department: { select: { name: true } },
  birthMonthDay: true,
  phoneExtension: true,
  workPhone: true,
  workEmail: true,
  contactUpdatedAt: true,
} as const;

type DirectoryRecord = Prisma.UserGetPayload<{ select: typeof DIRECTORY_SELECT }>;

const toDirectoryRow = (actor: MuelleActor, row: DirectoryRecord): MuelleDirectoryRow => ({
  id: row.id,
  name: [row.name, row.middleName, row.paternalSurname, row.maternalSurname].filter(Boolean).join(" "),
  jobTitle: row.jobTitle,
  departmentId: row.departmentId,
  departmentName: row.department?.name ?? null,
  birthMonthDay: row.birthMonthDay,
  phoneExtension: row.phoneExtension,
  workPhone: row.workPhone,
  workEmail: row.workEmail,
  contactUpdatedAt: row.contactUpdatedAt,
  canEdit: canEditContact(actor, row.id),
  isStaff: isActiveStaff({ ...row, active: true }),
});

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
      surveysPending: surveys.filter((survey) => survey.canAnswer),
      myBirthday: me?.birthMonthDay ?? null,
      toReceive,
    };
  }

  /** Directorio de personas activas. Cada palabra buscada debe aparecer en el nombre, área, puesto o contacto. */
  async directory(actor: MuelleActor, query?: string): Promise<MuelleDirectoryRow[]> {
    const words = query?.trim().split(/\s+/).filter(Boolean) ?? [];
    const rows = await this.db.user.findMany({
      where: {
        active: true,
        AND: words.map((word) => {
          const contains = { contains: word, mode: "insensitive" as const };
          return {
            OR: [
              { name: contains },
              { middleName: contains },
              { paternalSurname: contains },
              { maternalSurname: contains },
              { jobTitle: contains },
              { department: { name: contains } },
              { phoneExtension: contains },
            ],
          };
        }),
      },
      select: DIRECTORY_SELECT,
      orderBy: [{ name: "asc" }, { paternalSurname: "asc" }],
      take: 2000,
    });
    return rows.map((row) => toDirectoryRow(actor, row));
  }

  /** Guarda solo los datos de contacto presentes; "" los limpia. */
  async updateContact(actor: MuelleActor, userId: string, input: MuelleContactInput): Promise<MuelleDirectoryRow> {
    if (!canEditContact(actor, userId)) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    const person = await this.db.user.findFirst({ where: { id: userId, active: true }, select: { id: true } });
    if (!person) throw new HttpError(404, "MUELLE_PERSON_NOT_FOUND");
    const clean = (value: string | null | undefined) => (value === undefined ? undefined : value || null);
    const row = await this.db.user.update({
      where: { id: userId },
      data: {
        birthMonthDay: input.birthMonthDay,
        phoneExtension: clean(input.phoneExtension),
        workPhone: clean(input.workPhone),
        workEmail: clean(input.workEmail),
        contactUpdatedAt: new Date(),
      },
      select: DIRECTORY_SELECT,
    });
    return toDirectoryRow(actor, row);
  }

  /** Áreas activas, para elegir quién contesta una encuesta. */
  areas(): Promise<{ id: string; name: string }[]> {
    return this.db.department.findMany({
      where: { active: true },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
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
