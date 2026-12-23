import type { Prisma, PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import type { AuditLogger } from "@modules/users/services/user.service";
import { normalizeReason } from "@core/services/mail-errors";
import { deliverEmail } from "@core/services/mail";
import { testEmail } from "@core/services/email-templates";
import { env } from "@core/config/env.config";
import { currentLanguage } from "@core/i18n";
import { formatDateTime } from "@core/i18n/date-time";
import { z } from "zod";
import { HttpError } from "@core/middlewares/error.middleware";
import { paginatedQuery } from "@core/db/table";
import {
  orderByOf,
  parseTableParams,
  type ITDataTableFetchParams,
  type ITDataTableResponse,
} from "@core/utils/table";

const emailLogSelect = {
  id: true,
  to: true,
  subject: true,
  html: true,
  attachments: true,
  action: true,
  entityType: true,
  entityId: true,
  status: true,
  attempts: true,
  lastError: true,
  nextAttemptAt: true,
  sentAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

type EmailLogStatusValue = "PENDING" | "SENT" | "FAILED" | "CANCELLED";

const VALID_STATUSES: EmailLogStatusValue[] = ["PENDING", "SENT", "FAILED", "CANCELLED"];

/**
 * Lectura de la bitácora de envíos (`email_logs`) para el panel admin.
 * Server-side (post /mail/logs): `{ page, limit, filters, sort }` →
 * `{ data, total }`, con filtros opcionales por status/action/entityId.
 */
export class EmailLogService {
  constructor(
    private readonly db: PrismaClient = prismaClient,
    private readonly audit?: AuditLogger
  ) {}

  async table(body: unknown): Promise<ITDataTableResponse<unknown>> {
    const params = parseTableParams(body);
    const where: Prisma.EmailLogWhereInput = {};

    const status = params.filters.status as string | undefined;
    if (status) {
      if (!(VALID_STATUSES as string[]).includes(status)) {
        throw new HttpError(400, "INVALID_EMAIL_STATUS");
      }
      where.status = status as EmailLogStatusValue;
    }
    const action = params.filters.action as string | undefined;
    if (action) where.action = { contains: action, mode: "insensitive" };
    const entityId = params.filters.entityId as string | undefined;
    if (entityId) where.entityId = entityId;

    const orderBy = orderByOf(
      params.sort,
      {
        createdAt: "createdAt",
        updatedAt: "updatedAt",
        sentAt: "sentAt",
        status: "status",
        to: "to",
      },
      [{ createdAt: "desc" }]
    );

    return paginatedQuery({
      model: this.db.emailLog,
      where: where as Record<string, unknown>,
      orderBy: orderBy as unknown as never[],
      select: emailLogSelect as never,
      page: params.page,
      limit: params.limit,
    });
  }

  /**
   * Reintento manual: reinicia intentos y vuelve a encolar (PENDING). El
   * worker lo toma en el siguiente ciclo.
   */
  async retry(id: string) {
    const row = await this.db.emailLog.findUnique({ where: { id } });
    if (!row) throw new HttpError(404, "EMAIL_LOG_NOT_FOUND");
    if (row.status === "SENT") throw new HttpError(400, "EMAIL_ALREADY_SENT");

    return this.db.emailLog.update({
      where: { id },
      data: {
        status: "PENDING",
        attempts: 0,
        lastError: null,
        nextAttemptAt: new Date(),
      },
      select: emailLogSelect,
    });
  }

  /** Cancela un correo pendiente sin reintentar. */
  async cancel(id: string) {
    const row = await this.db.emailLog.findUnique({ where: { id } });
    if (!row) throw new HttpError(404, "EMAIL_LOG_NOT_FOUND");
    if (row.status === "SENT") throw new HttpError(400, "EMAIL_ALREADY_SENT");

    return this.db.emailLog.update({
      where: { id },
      data: { status: "CANCELLED", nextAttemptAt: null },
      select: emailLogSelect,
    });
  }

  /**
   * Resumen de correos FALLIDOS agrupados por motivo (`lastError`), top 10 por
   * cantidad. `total` cuenta todos los FAILED (no solo los del top).
   */
  async failedSummary() {
    const rows = await this.db.emailLog.findMany({
      where: { status: "FAILED" },
      select: { to: true, subject: true, lastError: true, updatedAt: true },
      orderBy: { updatedAt: "desc" },
    });
    const groups = new Map<
      string,
      { reason: string; count: number; lastAt: Date; sampleSubject: string; sampleTo: string }
    >();
    for (const r of rows) {
      const reason = normalizeReason(r.lastError);
      const g = groups.get(reason);
      if (g) {
        g.count += 1;
      } else {
        // Ordenado por updatedAt desc: la primera fila de cada grupo es la más reciente.
        groups.set(reason, { reason, count: 1, lastAt: r.updatedAt, sampleSubject: r.subject, sampleTo: r.to });
      }
    }
    const reasons = [...groups.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 10)
      .map((g) => ({ ...g, lastAt: g.lastAt.toISOString() }));
    return { total: rows.length, reasons };
  }

  /**
   * Borra los correos FALLIDOS (opcionalmente solo los anteriores a `before`).
   * Nunca toca SENT/PENDING/CANCELLED.
   */
  async deleteFailed(before: unknown, actor?: { id: string; name?: string | null }) {
    let beforeDate: Date | undefined;
    if (before !== undefined && before !== null && before !== "") {
      beforeDate = new Date(String(before));
      if (Number.isNaN(beforeDate.getTime())) throw new HttpError(400, "INVALID_BEFORE_DATE");
    }
    const { count } = await this.db.emailLog.deleteMany({
      where: { status: "FAILED", ...(beforeDate ? { createdAt: { lt: beforeDate } } : {}) },
    });
    if (this.audit) {
      await this.audit({
        action: "EMAIL_FAILED_DELETED",
        entityType: "EmailLog",
        entityId: "failed",
        userId: actor?.id,
        userName: actor?.name ?? undefined,
        metadata: { deleted: count, before: beforeDate?.toISOString() ?? null },
      } as never);
    }
    return { deleted: count };
  }

  /**
   * Envía un correo de prueba DIRECTO (sin cola) y devuelve el resultado real
   * del proveedor, para diagnosticar la configuración desde Catálogos.
   */
  async sendTest(
    input: unknown,
    actor?: { id?: string; name?: string | null }
  ): Promise<{ ok: boolean; dryRun: boolean; reason?: string }> {
    const { to } = z.object({ to: z.string().trim().email() }).parse(input);
    const lng = currentLanguage();
    const email = testEmail({ language: lng, actor: actor?.name ?? "—", date: await formatDateTime(new Date(), lng) });
    const result = await deliverEmail({ to, ...email, skipStakeholders: true });
    if (this.audit) {
      await this.audit({
        action: "EMAIL_TEST_SENT",
        entityType: "EmailLog",
        entityId: "test",
        userId: actor?.id,
        userName: actor?.name ?? undefined,
        metadata: { to, ok: result.ok, reason: result.ok ? null : result.reason },
      } as never);
    }
    return result.ok
      ? { ok: true, dryRun: env.EMAIL_DRY_RUN === true }
      : { ok: false, dryRun: false, reason: result.reason };
  }
}

export type { ITDataTableFetchParams };
