import type { Prisma, PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type { MuelleFeedbackCreateInput, MuelleFeedbackReviewDto } from "../models/dto/muelle-v3.dto";
import type { MuelleActor } from "../models/entity/muelle.entity";
import { withSerializable } from "./muelle.utils";
import type { MuelleRolesService } from "./muelle-roles.service";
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
  /** Solo lo lee Recursos Humanos (y quien lo mandó con su nombre). */
  hrOnly: boolean;
  canReply: boolean;
  reply: string | null;
  reviewedByName: string | null;
  createdAt: Date;
  /** "A mí también me pasa": cuántos lo marcaron y si yo soy uno. */
  supports: number;
  supportedByMe: boolean;
}

/** Quién ve también lo privado (lo enviado antes del tablero): Dirección y el rol Buzón. El admin no, salvo que lo tenga. */
export const canReviewFeedback = (actor: MuelleActor): boolean => actor.isDirection || actor.isFeedbackReviewer;

/** Quién responde y cambia el estado: lo enviado a RH, solo RH; lo público, también Dirección y Buzón; lo privado anterior, solo ellos. */
export const canReplyFeedback = (actor: MuelleActor, feedback: { isPublic: boolean; hrOnly: boolean }): boolean =>
  feedback.hrOnly ? actor.isHr : canReviewFeedback(actor) || (actor.isHr && feedback.isPublic);

const feedbackSelect = (userId: string) => ({
  id: true,
  folio: true,
  kind: true,
  departmentId: true,
  message: true,
  anonymous: true,
  status: true,
  isPublic: true,
  hrOnly: true,
  reply: true,
  createdAt: true,
  department: { select: { name: true } },
  sender: { select: { name: true } },
  reviewedBy: { select: { name: true } },
  supports: { where: { userId }, select: { userId: true } },
  _count: { select: { supports: true } },
}) as const;

type FeedbackRecord = {
  id: string;
  folio: string;
  kind: string;
  departmentId: string | null;
  message: string;
  anonymous: boolean;
  status: string;
  isPublic: boolean;
  hrOnly: boolean;
  reply: string | null;
  createdAt: Date;
  department: { name: string } | null;
  sender: { name: string } | null;
  reviewedBy: { name: string } | null;
  supports: { userId: string }[];
  _count: { supports: number };
};

const toRow = (actor: MuelleActor, row: FeedbackRecord): MuelleFeedbackRow => ({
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
  hrOnly: row.hrOnly,
  canReply: canReplyFeedback(actor, row),
  reply: row.reply,
  reviewedByName: row.reviewedBy?.name ?? null,
  createdAt: row.createdAt,
  supports: row._count.supports,
  supportedByMe: row.supports.length > 0,
});

export class MuelleFeedbackService {
  constructor(
    private readonly db: PrismaClient,
    private readonly roles: MuelleRolesService,
    private readonly notifier?: MuelleNotifier
  ) {}

  /**
   * Cualquiera escribe: para todo el personal o solo para Recursos Humanos.
   * Si es anónimo, `senderId` queda vacío y nadie sabe quién fue.
   */
  async create(
    actor: MuelleActor,
    input: MuelleFeedbackCreateInput,
    audience: "staff" | "hr" = "staff"
  ): Promise<MuelleFeedbackRow> {
    const hrOnly = audience === "hr";
    // Sin nadie en RH el mensaje se quedaría sin leer: mejor avisar.
    if (hrOnly && (await this.roles.hrUserIds()).length === 0) throw new HttpError(409, "MUELLE_HR_MISSING");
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
          isPublic: !hrOnly,
          hrOnly,
        },
        select: feedbackSelect(actor.id),
      });
    });
    await this.notifier?.notifyFeedback(created.folio, hrOnly);
    return toRow(actor, created);
  }

  /** Tablero: todo el personal lee los públicos; lo enviado a RH, solo RH; lo privado anterior, quien revisa. Cada quien ve lo suyo. */
  async list(actor: MuelleActor, status?: string): Promise<MuelleFeedbackRow[]> {
    const rows = await this.db.muelleFeedback.findMany({
      where: {
        ...(status && status !== "all" ? { status } : {}),
        OR: [
          { isPublic: true },
          { senderId: actor.id },
          ...(canReviewFeedback(actor) ? [{ hrOnly: false }] : []),
          ...(actor.isHr ? [{ hrOnly: true }] : []),
        ],
      },
      select: feedbackSelect(actor.id),
      orderBy: { createdAt: "desc" },
      take: 300,
    });
    return rows.map((row) => toRow(actor, row));
  }

  async review(actor: MuelleActor, id: string, input: ReviewInput): Promise<MuelleFeedbackRow> {
    if (!canReviewFeedback(actor) && !actor.isHr) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    const current = await this.db.muelleFeedback.findUnique({ where: { id }, select: { isPublic: true, hrOnly: true, senderId: true } });
    if (!current || !canReplyFeedback(actor, current)) throw new HttpError(404, "MUELLE_FEEDBACK_NOT_FOUND");
    const data: Prisma.MuelleFeedbackUpdateInput = {
      reviewedBy: { connect: { id: actor.id } },
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.reply !== undefined ? { reply: input.reply?.trim() || null } : {}),
    };
    const updated = await this.db.muelleFeedback.update({ where: { id }, data, select: feedbackSelect(actor.id) });
    if (current.senderId && current.senderId !== actor.id) {
      await this.notifier?.notifyFeedbackUpdate(updated.folio, current.senderId);
    }
    return toRow(actor, updated);
  }

  /** Marca o quita "A mí también me pasa" en un mensaje público. */
  async support(actor: MuelleActor, id: string, supported: boolean): Promise<MuelleFeedbackRow> {
    const current = await this.db.muelleFeedback.findUnique({ where: { id }, select: { isPublic: true } });
    if (!current?.isPublic) throw new HttpError(404, "MUELLE_FEEDBACK_NOT_FOUND");
    const key = { feedbackId: id, userId: actor.id };
    if (supported) {
      await this.db.muelleFeedbackSupport.createMany({ data: [key], skipDuplicates: true });
    } else {
      await this.db.muelleFeedbackSupport.deleteMany({ where: key });
    }
    const row = await this.db.muelleFeedback.findUniqueOrThrow({ where: { id }, select: feedbackSelect(actor.id) });
    return toRow(actor, row);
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
