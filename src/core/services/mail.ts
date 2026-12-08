import { Resend } from "resend";
import type * as nodemailer from "nodemailer";
import { LOGO_PUERTO_NUEVO_BASE64 } from "@core/assets/logoPuertoNuevo";
import { env } from "@core/config/env.config";
import { EMAIL_LOGO_CID } from "@core/services/email-templates";
import {
  noProviderFailure,
  resendFailure,
  smtpFailure,
  type DeliveryResult,
} from "@core/services/mail-errors";
import type { SysConfigService } from "@modules/config/services/sys-config.service";

/**
 * Adjunto de email. `inline: true` + `cid` embeble la imagen en el HTML
 * (`<img src="cid:...">`), lo único que Gmail/Outlook renderizan de forma
 * confiable — los `data:` URIs los descartan.
 */
export interface EmailAttachment {
  filename: string;
  content: Buffer | string;
  contentType?: string;
  /** Inline (cid:). Se referencia desde el HTML como `<img src="cid:...">`. */
  inline?: boolean;
  cid?: string;
}

const logoSrc = LOGO_PUERTO_NUEVO_BASE64.replace(/^data:image\/png;base64,/, "");

const logoAttachment = (): EmailAttachment => ({
  filename: "puerto-nuevo-logo.png",
  content: Buffer.from(logoSrc, "base64"),
  contentType: "image/png",
  inline: true,
  cid: EMAIL_LOGO_CID,
});

/**
 * Email transport. Dual provider:
 *   1. Resend (primary) cuando `RESEND_API_KEY` está configurado.
 *   2. SMTP / nodemailer (fallback) cuando `SMTP_HOST/USER/PASS` están configurados.
 *
 * Mantiene la firma pública `sendEmail({ to, subject, html })` que ya consumen
 * los triggers (welcome, documentUploaded, userDeactivated). Si ninguno de los
 * dos proveedores está configurado, el envío entra en dry-run y se registra
 * en consola.
 *
 * Los destinatarios CC ("stakeholders") se leen desde la tabla `sys_config`
 * (clave `EMAIL_NOTIFICATION_RECIPIENTS`) con cache TTL=60s administrado por
 * `SysConfigService.get`. Fallback legacy: variable de entorno
 * `NOTIFICATION_EMAILS`. El boot del API inyecta el servicio vía
 * `setSysConfigService()`; si todavía no se inyectó (tests que importan
 * `mail.ts` directo, scripts, etc.), se usa el env como fallback.
 */

type Nodemailer = typeof import("nodemailer");

let resendClient: Resend | null = null;
let transporter: nodemailer.Transporter | null = null;
let nodemailerModule: Nodemailer | null = null;
let sysConfigServiceRef: SysConfigService | null = null;
let seededFromEnv = false;

export const setSysConfigService = (svc: SysConfigService): void => {
  sysConfigServiceRef = svc;
};

const getResend = (): Resend | null => {
  if (!env.RESEND_API_KEY) return null;
  if (!resendClient) resendClient = new Resend(env.RESEND_API_KEY);
  return resendClient;
};

const hasSmtpConfig = (): boolean => !!env.SMTP_HOST && !!env.SMTP_USER && !!env.SMTP_PASS;

/** ¿Hay al menos un proveedor real (Resend o SMTP) o dry-run explícito? */
export const hasMailProvider = (): boolean =>
  env.EMAIL_DRY_RUN === true || !!env.RESEND_API_KEY || hasSmtpConfig();

const getTransporter = (): nodemailer.Transporter | null => {
  if (transporter) return transporter;
  if (!hasSmtpConfig()) return null;
  // Import dinámico para evitar coste en arranque si no se usa.
  if (!nodemailerModule) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    nodemailerModule = require("nodemailer") as Nodemailer;
  }
  transporter = nodemailerModule.createTransport({
    host: env.SMTP_HOST!,
    port: env.SMTP_PORT ?? 465,
    secure: env.SMTP_SECURE ?? (env.SMTP_PORT === 465),
    auth: {
      user: env.SMTP_USER!,
      pass: env.SMTP_PASS!,
    },
    connectionTimeout: env.SMTP_CONNECTION_TIMEOUT ?? 10_000,
  });
  return transporter;
};

const envFallbackRecipients = (): string[] =>
  env.NOTIFICATION_EMAILS
    ? env.NOTIFICATION_EMAILS.split(",")
        .map((email) => email.trim())
        .filter((email) => email.length > 0)
    : [];

/**
 * Resuelve los destinatarios CC. Lee la fila de `sys_config` (cache TTL
 * 60s dentro de `SysConfigService.get`). Si la BD no tiene la fila y aún
 * no se intentó el seed inicial, copia el valor de `NOTIFICATION_EMAILS`
 * a la tabla — una sola vez por proceso. Si todo falla, fallback a env.
 */
export const getNotificationRecipients = async (): Promise<string[]> => {
  if (!sysConfigServiceRef) {
    return envFallbackRecipients();
  }

  let row = await sysConfigServiceRef.get("EMAIL_NOTIFICATION_RECIPIENTS");

if (!row && !seededFromEnv) {
    const fromEnv = env.NOTIFICATION_EMAILS ?? "";
    if (fromEnv.length > 0) {
      try {
        await sysConfigServiceRef.seedFromValue(
          "EMAIL_NOTIFICATION_RECIPIENTS",
          fromEnv,
          "Notification CC recipients (initial seed from env)"
        );
        seededFromEnv = true;
        row = await sysConfigServiceRef.get("EMAIL_NOTIFICATION_RECIPIENTS");
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(
          "[mail] failed to seed EMAIL_NOTIFICATION_RECIPIENTS from env:",
          err
        );
      }
    } else {
      // Marca como intentado aunque no haya valor para evitar reintentos.
      seededFromEnv = true;
    }
  }

  if (!row || row.value.trim().length === 0) {
    return envFallbackRecipients();
  }

  return row.value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
};

const ENABLE_SEND_EMAIL_KEY = "ENABLE_SEND_EMAIL";

/**
 * Interruptor global de correo transaccional (`sys_config` → `ENABLE_SEND_EMAIL`,
 * editable por ADMIN desde /catalogos → Notificaciones).
 *
 * Convención fail-open: SOLO el valor exacto `"false"` (normalizado) deshabilita;
 * cualquier otro valor, una fila ausente o un error de lectura dejan el correo
 * habilitado. Si el servicio de config todavía no se inyectó (tests/scripts que
 * importan `mail.ts` directo), también devuelve `true`. Nunca lanza.
 *
 * Cache: `SysConfigService.upsert` refresca la entrada in-process, así que el
 * efecto es inmediato en la instancia que recibe el PUT; otras instancias del
 * API pueden tardar hasta `CACHE_TTL_MS` (60s) en verlo.
 */
export const isEmailSendingEnabled = async (): Promise<boolean> => {
  if (!sysConfigServiceRef) return true;
  try {
    const row = await sysConfigServiceRef.get(ENABLE_SEND_EMAIL_KEY);
    return (row?.value ?? "true").trim().toLowerCase() !== "false";
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      "[mail] failed to read ENABLE_SEND_EMAIL, defaulting to enabled:",
      err
    );
    return true;
  }
};

/**
 * Transport de correo de bajo nivel (Resend / SMTP / dry-run + logo `cid`).
 * Solo lo invoca el worker de la cola (`@core/services/email-queue`); los
 * triggers jamás llaman a esto dentro del request — encolan en `email_logs`.
 */
export const deliverEmail = async (input: {
  to: string | string[];
  subject: string;
  html: string;
  /** Adjuntos adicionales. El logo inline (cid) se agrega siempre. */
  attachments?: EmailAttachment[];
  /**
   * Si es `true`, NO se une con `EMAIL_NOTIFICATION_RECIPIENTS` (sys_config
   * ni fallback de env). El destinatario es exactamente `input.to`. Se usa en
   * los triggers de admin/HR (alta, baja, documento) que ya iteran la lista
   * de admins internamente para mandar un correo por destinatario.
   */
  skipStakeholders?: boolean;
}): Promise<DeliveryResult> => {
  const initialRecipients = Array.isArray(input.to) ? input.to : [input.to];
  const attachments = [logoAttachment(), ...(input.attachments ?? [])];
  // Union con los destinatarios CC configurados en EMAIL_NOTIFICATION_RECIPIENTS
  // (sys_config) con fallback a NOTIFICATION_EMAILS del env. Se omiten cuando
  // `skipStakeholders` es true (triggers que ya envían individualmente a cada
  // admin/HR). Mantenido como `to` (no bcc) porque los triggers los tratan
  // como destinatarios primarios. Dedupe vía Set para que un address que ya
  // aparezca en `input.to` no llegue dos veces.
  const stakeholders = input.skipStakeholders ? [] : await getNotificationRecipients();
  const recipients = [...new Set([...initialRecipients, ...stakeholders])];

  const dryRun = env.EMAIL_DRY_RUN === true;
  const resend = getResend();
  // SMTP también existe como fallback cuando Resend está configurado y falla.
  const tx = !dryRun ? getTransporter() : null;

  if (dryRun) {
    // eslint-disable-next-line no-console
    console.info(
      `[mail:dry-run] to=${recipients.join(",")} subject="${input.subject}"`
    );
    return { ok: true };
  }

  if (!resend && !tx) return noProviderFailure();

  // Último error de Resend: si SMTP también falla, se reportan ambos.
  let resendReason: string | null = null;

  if (resend) {
    try {
      const fromAddr =
        env.RESEND_FROM_EMAIL ?? env.SMTP_FROM ?? env.SMTP_USER ?? "noreply@axzy.dev";
      // Resend espera un header "From" con formato "Nombre <correo@dominio>".
      const fromHeader = fromAddr.includes("<") ? fromAddr : `Puerto Nuevo <${fromAddr}>`;
      const { error } = await resend.emails.send({
        from: fromHeader,
        to: recipients,
        subject: input.subject,
        html: input.html,
        attachments: attachments.map((a) => ({
          content: a.content,
          filename: a.filename,
          contentType: a.contentType,
          ...(a.inline && a.cid ? { inlineContentId: a.cid } : {}),
        })),
      });
      if (error) {
        // eslint-disable-next-line no-console
        console.error("[mail:resend] error:", error);
        const failure = resendFailure(error as { name?: string; message?: string; statusCode?: number });
        // Sin SMTP de respaldo, falla con el motivo real.
        if (!tx) return failure;
        resendReason = failure.reason;
      } else {
        // eslint-disable-next-line no-console
        console.info(`[mail:resend] sent to=${recipients.join(",")}`);
        return { ok: true };
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[mail:resend] exception:", err);
      const failure = resendFailure({ message: err instanceof Error ? err.message : String(err) });
      if (!tx) return failure;
      resendReason = failure.reason;
    }
  }

  if (tx) {
    try {
      await tx.sendMail({
        from: env.SMTP_FROM ?? env.SMTP_USER!,
        to: recipients.join(", "),
        subject: input.subject,
        html: input.html,
        attachments: attachments.map((a) => ({
          content: a.content,
          filename: a.filename,
          contentType: a.contentType,
          ...(a.inline && a.cid ? { cid: a.cid } : {}),
        })),
      });
      // eslint-disable-next-line no-console
      console.info(`[mail:smtp] sent to=${recipients.join(",")}`);
      return { ok: true };
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[mail:smtp] send failed:", err);
      const failure = smtpFailure(err);
      if (resendReason) {
        // Falló Resend y también el respaldo: se conserva el motivo de ambos.
        return { ...failure, reason: `${resendReason} | ${failure.reason}`.slice(0, 500) };
      }
      return failure;
    }
  }

  return noProviderFailure();
};

/** Wrapper booleano de `deliverEmail` para los llamadores que no necesitan el motivo. */
export const sendEmail = async (input: Parameters<typeof deliverEmail>[0]): Promise<boolean> =>
  (await deliverEmail(input)).ok;