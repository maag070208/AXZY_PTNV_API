import type { PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type { MuelleCalendarEventInput } from "../models/dto/muelle-v3.dto";
import type { MuelleActor } from "../models/entity/muelle.entity";

export interface MuelleCalendarEventRow {
  id: string;
  title: string;
  type: string;
  startsAt: Date;
  endsAt: Date;
  allDay: boolean;
  location: string | null;
  departmentId: string | null;
  departmentName: string | null;
  description: string | null;
  authorId: string;
  authorName: string;
  canEdit: boolean;
  /** Otros eventos en el mismo lugar que se enciman con este. Solo avisa, no bloquea. */
  overlaps: { id: string; title: string; startsAt: Date; endsAt: Date }[];
}

/** Quién agrega eventos: jefes, gerentes, Compras, Dirección y admin. Todos los ven. */
export const canAddCalendarEvent = (actor: MuelleActor): boolean =>
  actor.isAdmin || actor.isHead || actor.isManager || actor.isPurchasing || actor.isDirection;

/** Convierte la fecha local del hotel. Todo el día: inicio 00:00 y fin 23:59:59. */
export const parseLocalDate = (value: string, endOfDay = false): Date => {
  if (value.length === 10) return new Date(`${value}T${endOfDay ? "23:59:59" : "00:00:00"}`);
  return new Date(`${value}:00`);
};

export class MuelleCalendarService {
  constructor(private readonly db: PrismaClient) {}

  async list(actor: MuelleActor, from: string, to: string): Promise<MuelleCalendarEventRow[]> {
    const start = parseLocalDate(from);
    const end = parseLocalDate(to, true);
    const rows = await this.db.muelleCalendarEvent.findMany({
      where: { startsAt: { lte: end }, endsAt: { gte: start } },
      select: EVENT_SELECT,
      orderBy: { startsAt: "asc" },
      take: 500,
    });
    return rows.map((row) => this.toRow(row, [], actor));
  }

  /** Próximos eventos desde ahora (para el portal). */
  async upcoming(actor: MuelleActor, limit = 5): Promise<MuelleCalendarEventRow[]> {
    const rows = await this.db.muelleCalendarEvent.findMany({
      where: { endsAt: { gte: new Date() } },
      select: EVENT_SELECT,
      orderBy: { startsAt: "asc" },
      take: limit,
    });
    return rows.map((row) => this.toRow(row, [], actor));
  }

  async create(actor: MuelleActor, input: MuelleCalendarEventInput): Promise<MuelleCalendarEventRow> {
    if (!canAddCalendarEvent(actor)) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    const { startsAt, endsAt } = this.range(input);
    const created = await this.db.muelleCalendarEvent.create({
      data: this.data(input, startsAt, endsAt, actor.id),
      select: { id: true },
    });
    return this.getRow(created.id, actor);
  }

  async update(actor: MuelleActor, id: string, input: MuelleCalendarEventInput): Promise<MuelleCalendarEventRow> {
    const current = await this.db.muelleCalendarEvent.findUnique({
      where: { id },
      select: { id: true, authorId: true },
    });
    if (!current) throw new HttpError(404, "MUELLE_EVENT_NOT_FOUND");
    if (current.authorId !== actor.id && !actor.isAdmin) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    const { startsAt, endsAt } = this.range(input);
    await this.db.muelleCalendarEvent.update({
      where: { id },
      data: this.data(input, startsAt, endsAt, current.authorId),
    });
    return this.getRow(id, actor);
  }

  async remove(actor: MuelleActor, id: string): Promise<void> {
    const current = await this.db.muelleCalendarEvent.findUnique({ where: { id }, select: { authorId: true } });
    if (!current) throw new HttpError(404, "MUELLE_EVENT_NOT_FOUND");
    if (current.authorId !== actor.id && !actor.isAdmin) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    await this.db.muelleCalendarEvent.delete({ where: { id } });
  }

  private range(input: MuelleCalendarEventInput): { startsAt: Date; endsAt: Date } {
    const allDay = input.allDay === true;
    const startsAt = parseLocalDate(input.startsAt);
    const endsAt = allDay ? parseLocalDate(input.endsAt.slice(0, 10), true) : parseLocalDate(input.endsAt);
    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) {
      throw new HttpError(400, "MUELLE_DATE_INVALID");
    }
    if (endsAt < startsAt) throw new HttpError(400, "MUELLE_DATE_RANGE_INVALID");
    return { startsAt, endsAt };
  }

  private data(input: MuelleCalendarEventInput, startsAt: Date, endsAt: Date, authorId: string) {
    return {
      title: input.title.trim(),
      type: input.type,
      startsAt,
      endsAt,
      allDay: input.allDay === true,
      location: input.location?.trim() || null,
      departmentId: input.departmentId || null,
      description: input.description?.trim() || null,
      authorId,
    };
  }

  private async getRow(id: string, actor: MuelleActor): Promise<MuelleCalendarEventRow> {
    const row = await this.db.muelleCalendarEvent.findUnique({ where: { id }, select: EVENT_SELECT });
    if (!row) throw new HttpError(404, "MUELLE_EVENT_NOT_FOUND");
    const overlaps = row.location
      ? await this.db.muelleCalendarEvent.findMany({
          where: {
            id: { not: id },
            location: { equals: row.location, mode: "insensitive" },
            startsAt: { lt: row.endsAt },
            endsAt: { gt: row.startsAt },
          },
          select: { id: true, title: true, startsAt: true, endsAt: true },
          take: 20,
        })
      : [];
    return this.toRow(row, overlaps, actor);
  }

  private toRow(
    row: EventRecord,
    overlaps: { id: string; title: string; startsAt: Date; endsAt: Date }[],
    actor?: MuelleActor
  ): MuelleCalendarEventRow {
    return {
      id: row.id,
      title: row.title,
      type: row.type,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      allDay: row.allDay,
      location: row.location,
      departmentId: row.departmentId,
      departmentName: row.department?.name ?? null,
      description: row.description,
      authorId: row.authorId,
      authorName: row.author.name,
      canEdit: actor ? actor.id === row.authorId || actor.isAdmin : false,
      overlaps,
    };
  }
}

const EVENT_SELECT = {
  id: true,
  title: true,
  type: true,
  startsAt: true,
  endsAt: true,
  allDay: true,
  location: true,
  departmentId: true,
  description: true,
  authorId: true,
  department: { select: { name: true } },
  author: { select: { name: true } },
} as const;

type EventRecord = {
  id: string;
  title: string;
  type: string;
  startsAt: Date;
  endsAt: Date;
  allDay: boolean;
  location: string | null;
  departmentId: string | null;
  description: string | null;
  authorId: string;
  department: { name: string } | null;
  author: { name: string };
};
