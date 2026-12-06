import { prismaClient } from "@core/config/database";
import { broadcastToUser } from "@core/services/ably";
import { formatDateTime, label, systemLanguage, t } from "@core/i18n";
import { enqueueEmail } from "@core/services/email-queue";
import { rosterAlertEmail, waitlistOfferEmail } from "@core/services/email-templates";
import { getMatrix } from "@core/permissions";
import type {
  CreateNotificationInput,
  NotifyDocumentUploadedInput,
  NotifyRecipientSummary,
  NotifyRosterAlertInput,
  NotifyWaitlistOfferedInput,
  NotifyUserCreatedInput,
  NotifyUserDeactivatedInput,
  NotificationPort,
} from "../models/entity/notification.entity";

const ADMIN_HR_ROLES = ["ADMIN", "HUMAN_RESOURCES"] as const;

export class NotificationService implements NotificationPort {
  constructor(private readonly db = prismaClient) {}

  createNotification(input: CreateNotificationInput) {
    return this.db.notification.create({ data: input });
  }

  async createManyNotifications(inputs: CreateNotificationInput[]) {
    if (inputs.length === 0) return;
    return this.db.notification.createMany({ data: inputs });
  }

  listNotifications(userId: string, unreadOnly = false) {
    return this.db.notification.findMany({
      where: {
        userId,
        ...(unreadOnly ? { read: false } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
  }

  async getUnreadCount(userId: string) {
    return this.db.notification.count({ where: { userId, read: false } });
  }

  async markAsRead(id: string, userId: string) {
    return this.db.notification.updateMany({
      where: { id, userId },
      data: { read: true },
    });
  }

  async markAllAsRead(userId: string) {
    return this.db.notification.updateMany({
      where: { userId, read: false },
      data: { read: true },
    });
  }

  async deleteNotification(id: string, userId: string) {
    return this.db.notification.deleteMany({ where: { id, userId } });
  }

  async notifyTicketComment(
    ticketId: string,
    ticketTitle: string,
    authorId: string,
    authorName: string,
    text: string
  ) {
    const ticket = await this.db.ticket.findUnique({
      where: { id: ticketId },
      select: { createdById: true, assignedToId: true },
    });
    if (!ticket) return;

    const recipientIds = new Set<string>();
    if (ticket.createdById && ticket.createdById !== authorId) recipientIds.add(ticket.createdById);
    if (ticket.assignedToId && ticket.assignedToId !== authorId) recipientIds.add(ticket.assignedToId);

    if (recipientIds.size === 0) return;

    // Se guardan ya traducidas: el idioma es el del sistema, no el del actor.
    const lng = await systemLanguage();
    const notifications = Array.from(recipientIds).map((userId) => ({
      userId,
      type: "COMMENT",
      title: t("notifications.ticketComment", { author: authorName, ticket: ticketTitle }, lng),
      detail: text.length > 120 ? text.slice(0, 120) + "..." : text,
      ticketId,
    }));

    await this.db.notification.createMany({ data: notifications });

    for (const n of notifications) {
      broadcastToUser(n.userId, {
        type: n.type,
        title: n.title,
        detail: n.detail,
        ticketId: n.ticketId,
        createdAt: new Date().toISOString(),
      }).catch(() => {});
    }
  }

  async notifyTicketAssigned(
    ticketId: string,
    ticketTitle: string,
    assignedToId: string,
    assignedBy: string
  ) {
    const lng = await systemLanguage();
    const notif = await this.db.notification.create({
      data: {
        userId: assignedToId,
        type: "ASSIGNED",
        title: t("notifications.ticketAssigned", { ticket: ticketTitle }, lng),
        detail: t("notifications.ticketAssignedDetail", { actor: assignedBy }, lng),
        ticketId,
      },
    });
    broadcastToUser(assignedToId, { ...notif, createdAt: notif.createdAt.toISOString() }).catch(() => {});
  }

  async notifyTicketStatusChanged(
    ticketId: string,
    ticketTitle: string,
    newStatus: string,
    changedBy: string,
    targetUserId: string
  ) {
    const lng = await systemLanguage();
    const notif = await this.db.notification.create({
      data: {
        userId: targetUserId,
        type: "TICKET_UPDATED",
        title: t("notifications.ticketStatusChanged", { ticket: ticketTitle }, lng),
        detail: t(
          "notifications.ticketStatusChangedDetail",
          { status: label("ticketStatus", newStatus, lng), actor: changedBy },
          lng
        ),
        ticketId,
      },
    });
    broadcastToUser(targetUserId, { ...notif, createdAt: notif.createdAt.toISOString() }).catch(() => {});
  }

  /** El ticket se levantó a nombre del usuario (lo pidió por teléfono). */
  async notifyTicketCaptured(
    ticketId: string,
    ticketTitle: string,
    ownerId: string,
    capturedBy: string
  ) {
    const lng = await systemLanguage();
    const notif = await this.db.notification.create({
      data: {
        userId: ownerId,
        type: "TICKET_CREATED",
        title: t("notifications.ticketCaptured", { ticket: ticketTitle }, lng),
        detail: t("notifications.ticketCapturedDetail", { actor: capturedBy }, lng),
        ticketId,
      },
    });
    broadcastToUser(ownerId, { ...notif, createdAt: notif.createdAt.toISOString() }).catch(() => {});
  }

  /**
   * Devuelve los destinatarios con rol ADMIN o RECURSOS_HUMANOS, activos, con
   * email. Excluye al actor para evitar auto-notificarse. Sin cache (R7): se
   * resuelve en cada evento; el volumen es chico y simplifica el manejo de
   * altas/bajas concurrentes.
   */
  private async resolveAdminHrRecipients(
    actorId: string
  ): Promise<{ id: string; email: string; name: string }[]> {
    const recipients = await this.db.user.findMany({
      where: {
        role: { in: [...ADMIN_HR_ROLES] },
        active: true,
        email: { not: null },
        NOT: { id: actorId },
      },
      select: { id: true, email: true, name: true },
    });
    return recipients.filter((r): r is { id: string; email: string; name: string } => !!r.email);
  }

  async notifyUserCreated(input: NotifyUserCreatedInput): Promise<NotifyRecipientSummary> {
    const recipients = await this.resolveAdminHrRecipients(input.actorId);
    if (recipients.length === 0) {
      return { count: 0, recipientIds: [] };
    }

    const actor = await this.db.user.findUnique({
      where: { id: input.actorId },
      select: { name: true },
    });
    const lng = await systemLanguage();
    const actorName = actor?.name ?? t("labels.administrator", {}, lng);

    const userEmail = input.userEmail ?? t("labels.noEmail", {}, lng);

    const notifications: CreateNotificationInput[] = recipients.map((r) => ({
      userId: r.id,
      type: "USER_CREATED",
      title: t("notifications.userCreated", { name: input.userName }, lng),
      detail: t("notifications.userCreatedDetail", { email: userEmail, actor: actorName }, lng),
    }));

    await this.createManyNotifications(notifications);

    for (const n of notifications) {
      broadcastToUser(n.userId, {
        type: n.type,
        title: n.title,
        detail: n.detail,
        createdAt: new Date().toISOString(),
      }).catch(() => {});
    }

    return { count: notifications.length, recipientIds: recipients.map((r) => r.id) };
  }

  async notifyUserDeactivated(
    input: NotifyUserDeactivatedInput
  ): Promise<NotifyRecipientSummary> {
    const recipients = await this.resolveAdminHrRecipients(input.actorId);
    if (recipients.length === 0) {
      return { count: 0, recipientIds: [] };
    }

    const actor = await this.db.user.findUnique({
      where: { id: input.actorId },
      select: { name: true },
    });
    const lng = await systemLanguage();
    const actorName = actor?.name ?? t("labels.administrator", {}, lng);

    const notifications: CreateNotificationInput[] = recipients.map((r) => ({
      userId: r.id,
      type: "USER_DEACTIVATED",
      title: t("notifications.userDeactivated", { name: input.userName }, lng),
      detail: t("notifications.userDeactivatedDetail", { reason: input.reason, actor: actorName }, lng),
    }));

    await this.createManyNotifications(notifications);

    for (const n of notifications) {
      broadcastToUser(n.userId, {
        type: n.type,
        title: n.title,
        detail: n.detail,
        createdAt: new Date().toISOString(),
      }).catch(() => {});
    }

    return { count: notifications.length, recipientIds: recipients.map((r) => r.id) };
  }

  /**
   * Aviso a RH del padrón del reloj: campanita para cada admin/HR y correo a
   * su dirección. Solo se llama cuando hay bajas pendientes, reapariciones o una
   * corrida sospechosa.
   */
  async notifyRosterAlert(input: NotifyRosterAlertInput): Promise<NotifyRecipientSummary> {
    const recipients = await this.resolveAdminHrRecipients("");
    if (recipients.length === 0) {
      return { count: 0, recipientIds: [] };
    }
    const lng = await systemLanguage();
    const vars = { pending: input.pending, reappeared: input.reappeared };
    const title = t(
      input.suspicious ? "notifications.rosterAlertSuspicious" : "notifications.rosterAlert",
      vars,
      lng
    );
    const detail = t("notifications.rosterAlertDetail", {}, lng);

    await this.createManyNotifications(
      recipients.map((r) => ({ userId: r.id, type: "TIME_CLOCK_ROSTER", title, detail }))
    );
    for (const r of recipients) {
      broadcastToUser(r.id, {
        type: "TIME_CLOCK_ROSTER",
        title,
        detail,
        createdAt: new Date().toISOString(),
      }).catch(() => {});
      const { subject, html } = rosterAlertEmail({ language: lng, ...input });
      void enqueueEmail({
        to: r.email,
        subject,
        html,
        action: "time_clock.roster",
        entityType: "TimeClockRosterRun",
      });
    }
    return { count: recipients.length, recipientIds: recipients.map((r) => r.id) };
  }

  /**
   * Lista de espera de recepción: se ofreció una habitación. Campanita para los
   * usuarios con `reception.manage` y, si el huésped dejó correo, aviso por la
   * cola de correo. Best-effort: el llamador lo envuelve en try/catch.
   */
  async notifyWaitlistOffered(input: NotifyWaitlistOfferedInput): Promise<NotifyRecipientSummary> {
    const matrix = getMatrix();
    const roles = Object.keys(matrix).filter((role) => {
      const scope = matrix[role]?.["reception.manage"];
      return scope !== undefined && scope !== "NONE";
    });
    const recipients =
      roles.length === 0
        ? []
        : await this.db.user.findMany({
            where: {
              active: true,
              OR: [{ role: { in: roles } }, { extraRoles: { some: { role: { in: roles } } } }],
            },
            select: { id: true },
          });

    const lng = await systemLanguage();
    const expires = formatDateTime(input.expiresAt, lng);
    const title = t("notifications.waitlistOffered", { roomType: input.roomType, guest: input.guestName }, lng);
    const detail = t(
      "notifications.waitlistOfferedDetail",
      { arrival: input.arrivalDate, departure: input.departureDate, expires },
      lng
    );

    await this.createManyNotifications(
      recipients.map((r) => ({ userId: r.id, type: "RECEPTION_WAITLIST", title, detail }))
    );
    for (const r of recipients) {
      broadcastToUser(r.id, {
        type: "RECEPTION_WAITLIST",
        title,
        detail,
        createdAt: new Date().toISOString(),
      }).catch(() => {});
    }

    if (input.guestEmail) {
      const { subject, html } = waitlistOfferEmail({
        language: lng,
        roomType: input.roomType,
        arrival: input.arrivalDate,
        departure: input.departureDate,
        expiresAt: input.expiresAt,
      });
      void enqueueEmail({
        to: input.guestEmail,
        subject,
        html,
        action: "reception.waitlist",
        entityType: "Reservation",
        entityId: input.reservationId,
      });
    }
    return { count: recipients.length, recipientIds: recipients.map((r) => r.id) };
  }

  async notifyDocumentUploaded(
    input: NotifyDocumentUploadedInput
  ): Promise<NotifyRecipientSummary> {
    const recipients = await this.resolveAdminHrRecipients(input.actorId);
    if (recipients.length === 0) {
      return { count: 0, recipientIds: [] };
    }

    const actor = await this.db.user.findUnique({
      where: { id: input.actorId },
      select: { name: true },
    });
    const lng = await systemLanguage();
    const actorName = actor?.name ?? t("labels.administrator", {}, lng);

    const notifications: CreateNotificationInput[] = recipients.map((r) => ({
      userId: r.id,
      type: "EMPLOYEE_DOC_UPLOADED",
      title: t("notifications.documentUploaded", { name: input.userName }, lng),
      detail: t(
        "notifications.documentUploadedDetail",
        { type: input.typeName, document: input.documentName, actor: actorName },
        lng
      ),
    }));

    await this.createManyNotifications(notifications);

    for (const n of notifications) {
      broadcastToUser(n.userId, {
        type: n.type,
        title: n.title,
        detail: n.detail,
        createdAt: new Date().toISOString(),
      }).catch(() => {});
    }

    return { count: notifications.length, recipientIds: recipients.map((r) => r.id) };
  }
}