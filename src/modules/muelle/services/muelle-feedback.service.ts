import type { Prisma, PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type { MuelleFeedbackCreateInput, MuelleFeedbackReviewDto } from "../models/dto/muelle-v3.dto";
import type { MuelleActor } from "../models/entity/muelle.entity";
import { withSerializable } from "./muelle.utils";
import type { MuelleNotifier } from "./muelle-notifier.service";
import type { z } from "zod";

type ReviewInput = z.infer<typeof MuelleFeedbackReviewDto>;

export interface MuelleFeedbackRow {
  id: string;
  folio: string;
  kind: string;
  departmentId: string | null;
  departmentName: string | null;
  message: string;
  anonymous: boolean;
  /** Nombre de quien lo envió; null si es anónimo (nadie lo sabe, ni Sistemas). */
  senderName: string | null;
  status: string;
  /** `false` = se envió cuando el buzón era privado: solo lo ve quien revisa (y quien lo mandó). */
  isPublic: boolean;
  reply: string | null;
  reviewedByName: string | null;
  createdAt: Date;
}

/** Quién responde y cambia el estado (leer los públicos lo puede todo el personal): Dirección y quien tenga el rol Buzón. El admin no, salvo que lo tenga. */
export const canReviewFeedback = (actor: MuelleActor): boolean => actor.isDirection || actor.isFeedbackReviewer;

const FEEDBACK_SELECT = {
  id: true,
  folio: true,
  kind: true,
  departmentId: true,
  message: true,
  anonymous: true,
  status: true,
  isPublic: true,
  reply: true,
  createdAt: true,
  department: { select: { name: true } },
  sender: { select: { name: true } },
  reviewedBy: { select: { name: true } },
} as const;

type FeedbackRecord = {
  id: string;
  folio: string;
  kind: string;
  departmentId: string | null;
  message: string;
  anonymous: boolean;
  status: string;
  isPublic: boolean;
  reply: string | null;
  createdAt: Date;
  department: { name: string } | null;
  sender: { name: string } | null;
  reviewedBy: { name: string } | null;
};

const toRow = (row: FeedbackRecord): MuelleFeedbackRow => ({
  id: row.id,
  folio: row.folio,
  kind: row.kind,
  departmentId: row.departmentId,
  departmentName: row.department?.name ?? null,
  message: row.message,
  anonymous: row.anonymous,
  senderName: row.anonymous ? null : (row.sender?.name ?? null),
  status: row.status,
  isPublic: row.isPublic,
  reply: row.reply,
  reviewedByName: row.reviewedBy?.name ?? null,
  createdAt: row.createdAt,
});

export class MuelleFeedbackService {
  constructor(
    private readonly db: PrismaClient,
    private readonly notifier?: MuelleNotifier
  ) {}

  /** Cualquiera escribe. Lo ve todo el personal; si es anónimo, `senderId` queda vacío y nadie sabe quién fue. */
  async create(actor: MuelleActor, input: MuelleFeedbackCreateInput): Promise<MuelleFeedbackRow> {
    if (input.departmentId) {
      const exists = await this.db.department.findUnique({ where: { id: input.departmentId }, select: { id: true } });
      if (!exists) throw new HttpError(400, "MUELLE_DEPARTMENT_REQUIRED");
    }
    const anonymous = input.anonymous === true;
    const created = await withSerializable(this.db, async (tx) => {
      const folio = await this.nextFolio(tx);
      return tx.muelleFeedback.create({
        data: {
          folio,
          kind: input.kind,
          departmentId: input.departmentId || null,
          message: input.message.trim(),
          anonymous,
          senderId: anonymous ? null : actor.id,
          status: "new",
          isPublic: true,
        },
        select: FEEDBACK_SELECT,
      });
    });
    await this.notifier?.notifyFeedback(created.folio);
    return toRow(created);
  }

  /** Lo que el actor mandó con su nombre (los anónimos no aparecen). */
  async mine(actor: MuelleActor): Promise<MuelleFeedbackRow[]> {
    const rows = await this.db.muelleFeedback.findMany({
      where: { senderId: actor.id },
      select: FEEDBACK_SELECT,
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    return rows.map(toRow);
  }

  /** Tablero: todo el personal lee los públicos; lo privado anterior solo quien revisa y quien lo envió. */
  async list(actor: MuelleActor, status?: string): Promise<MuelleFeedbackRow[]> {
    const rows = await this.db.muelleFeedback.findMany({
      where: {
        ...(status && status !== "all" ? { status } : {}),
        ...(canReviewFeedback(actor) ? {} : { OR: [{ isPublic: true }, { senderId: actor.id }] }),
      },
      select: FEEDBACK_SELECT,
      orderBy: { createdAt: "desc" },
      take: 300,
    });
    return rows.map(toRow);
  }

  async review(actor: MuelleActor, id: string, input: ReviewInput): Promise<MuelleFeedbackRow> {
    if (!canReviewFeedback(actor)) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    const current = await this.db.muelleFeedback.findUnique({ where: { id }, select: { id: true } });
    if (!current) throw new HttpError(404, "MUELLE_FEEDBACK_NOT_FOUND");
    const data: Prisma.MuelleFeedbackUpdateInput = {
      reviewedBy: { connect: { id: actor.id } },
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.reply !== undefined ? { reply: input.reply?.trim() || null } : {}),
    };
    const updated = await this.db.muelleFeedback.update({ where: { id }, data, select: FEEDBACK_SELECT });
    return toRow(updated);
  }

  /** Folio `BZ-0001`, consecutivo. */
  private async nextFolio(tx: Prisma.TransactionClient): Promise<string> {
    const rows = await tx.$queryRaw<{ next: number }[]>`
      SELECT COALESCE(MAX(CAST(SUBSTRING("folio" FROM 4) AS INTEGER)), 0) + 1 AS "next"
      FROM "muelle_feedback"
      WHERE "folio" ~ '^BZ-[0-9]+$'
    `;
    return `BZ-${String(Number(rows[0]?.next ?? 1)).padStart(4, "0")}`;
  }
}
