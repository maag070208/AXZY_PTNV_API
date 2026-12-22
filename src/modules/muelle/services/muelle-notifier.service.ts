import { broadcastToUser } from "@core/services/ably";
import { systemLanguage, t } from "@core/i18n";
import type { NotificationPort } from "@modules/notifications";
import { MuelleRolesService } from "./muelle-roles.service";

export type MuelleOrderEvent =
  | "created"
  | "approved"
  | "rejected"
  | "fulfilled"
  | "received"
  | "cancelled"
  | "reminder";

interface NotifyOrder {
  id: string;
  folio: string;
  requesterId: string;
  departmentId: string;
  departmentName: string;
  requesterName: string;
  status: string;
}

/**
 * Único punto de notificaciones de Muelle. No hay webhook HTTP: se usa el
 * servicio de notificaciones del sistema (campana + Ably). Los avisos se
 * guardan ya traducidos, en el idioma del sistema.
 *
 * Un fallo al notificar NUNCA tumba la operación: la orden ya quedó firmada.
 */
export class MuelleNotifier {
  constructor(
    private readonly notifications: NotificationPort,
    private readonly roles: MuelleRolesService
  ) {}

  async notify(event: MuelleOrderEvent, order: NotifyOrder): Promise<void> {
    try {
      const recipients = await this.recipientsFor(event, order);
      if (recipients.length === 0 && event !== "approved") return;

      const lng = await systemLanguage();
      const title = t(
        `muelle.notifications.${this.titleKeyOf(event, order.status)}`,
        { folio: order.folio },
        lng
      );
      const detail = t(
        "muelle.notifications.detail",
        { requester: order.requesterName, department: order.departmentName },
        lng
      );

      await this.deliver(recipients, title, detail);

      // Pasó a Compras: también se entera quien la pidió.
      if (event === "approved" && order.status === "pending_purchasing") {
        await this.deliver(
          [order.requesterId],
          t("muelle.notifications.head_signed", { folio: order.folio }, lng),
          detail
        );
      }
    } catch {
      // Best-effort: la verdad de la orden está en la base.
    }
  }

  private titleKeyOf(event: MuelleOrderEvent, resultStatus: string) {
    if (event !== "approved") return event;
    return resultStatus === "authorized" ? "authorized" : "pending";
  }

  private async recipientsFor(event: MuelleOrderEvent, order: NotifyOrder): Promise<string[]> {
    if (event === "created") {
      const heads = await this.roles.headsOf(order.departmentId);
      return heads.filter((id) => id !== order.requesterId);
    }

    if (event === "approved") {
      if (order.status === "pending_purchasing") {
        return this.roles.signersFor(order.status, order.departmentId);
      }
      // authorized: avisa al solicitante y a Compras (es quien surte).
      return [order.requesterId, ...(await this.roles.peopleWith("isPurchasing"))];
    }

    if (event === "received") {
      // El área confirmó: avisa a Compras, que la compró, y a quien la pidió.
      return [order.requesterId, ...(await this.roles.peopleWith("isPurchasing"))];
    }

    if (event === "reminder") {
      return order.status === "authorized"
        ? this.roles.peopleWith("isPurchasing")
        : this.roles.signersFor(order.status, order.departmentId);
    }

    if (event === "rejected" || event === "fulfilled" || event === "cancelled") {
      return [order.requesterId];
    }

    return [];
  }

  /** Crea la notificación para cada destinatario y la empuja en vivo. Best-effort. */
  private async deliver(recipients: string[], title: string, detail: string): Promise<void> {
    for (const userId of new Set(recipients)) {
        const created = (await this.notifications.createNotification({
          userId,
          type: "MUELLE_PURCHASE_ORDER",
          title,
          detail,
        })) as { id?: string; createdAt?: Date } | null;
        await broadcastToUser(userId, {
          id: created?.id,
          type: "MUELLE_PURCHASE_ORDER",
          title,
          detail,
          createdAt: (created?.createdAt ?? new Date()).toISOString(),
        }).catch(() => undefined);
      }

  }

  /** v3: mensaje nuevo en el buzón. Nunca incluye quién lo envió (anónimo real). */
  async notifyFeedback(folio: string, hrOnly: boolean): Promise<void> {
    try {
      const recipients = [
        ...(await this.roles.hrUserIds()),
        // Lo enviado solo a RH no le avisa a nadie más.
        ...(hrOnly ? [] : await this.roles.peopleWith("isFeedbackReviewer")),
        ...(hrOnly ? [] : await this.roles.peopleWith("isDirection")),
      ];
      if (recipients.length === 0) return;
      const lng = await systemLanguage();
      const title = t("muelle.notifications.feedback_new", { folio }, lng);
      await this.deliver([...new Set(recipients)], title, t("muelle.notifications.feedback_detail", {}, lng));
    } catch {
      // Best-effort: el mensaje ya quedó guardado.
    }
  }

  /** Respuesta o cambio de estado, a quien lo mandó con su nombre (en los anónimos no hay a quién avisar). */
  async notifyFeedbackUpdate(folio: string, senderId: string): Promise<void> {
    try {
      const lng = await systemLanguage();
      await this.deliver(
        [senderId],
        t("muelle.notifications.feedback_update", { folio }, lng),
        t("muelle.notifications.feedback_update_detail", {}, lng)
      );
    } catch {
      // Best-effort: la respuesta ya quedó guardada.
    }
  }

  /** Apoyo al personal: a la persona, o a quien le toca validar. Nunca dice puntajes. */
  async notifySupport(
    event: "assigned" | "submitted" | "approved" | "returned" | "adjusted",
    recipients: string[],
    detail: string
  ): Promise<void> {
    try {
      if (recipients.length === 0) return;
      const lng = await systemLanguage();
      await this.deliver(recipients, t(`muelle.notifications.support_${event}`, {}, lng), detail);
    } catch {
      // Best-effort: el cambio ya quedó guardado.
    }
  }

  /** v3: encuesta nueva para quienes deben contestarla (su área, o todo el hotel). */
  async notifySurvey(title: string, departmentId: string | null): Promise<void> {
    try {
      const recipients = await this.roles.activeUserIds(departmentId);
      if (recipients.length === 0) return;
      const lng = await systemLanguage();
      const text = t("muelle.notifications.survey_new", { title }, lng);
      await this.deliver(recipients, text, t("muelle.notifications.survey_detail", {}, lng));
    } catch {
      // Best-effort: la encuesta ya quedó publicada.
    }
  }
}
