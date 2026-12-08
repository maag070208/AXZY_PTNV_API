/**
 * Reglas puras de clasificación de errores de entrega de correo. Sin I/O ni
 * dependencias (las usan `mail.ts`, la cola y las pruebas unitarias).
 */

export type DeliveryFailureKind = "no_provider" | "rate_limit" | "other";

export type DeliveryResult =
  | { ok: true }
  | { ok: false; reason: string; retryable: boolean; kind: DeliveryFailureKind };

export const NO_PROVIDER_REASON =
  "No hay proveedor de correo configurado (RESEND_API_KEY o SMTP_HOST/USER/PASS)";

/** Largo máximo del motivo que se guarda en `email_logs.lastError`. */
export const MAX_REASON_LENGTH = 500;

/** Quita secretos que pudieran venir dentro de un mensaje de error del proveedor. */
export const redactSecrets = (text: string): string =>
  text
    .replace(/\bre_[A-Za-z0-9_]{8,}\b/g, "[redacted]")
    .replace(/(api[_-]?key|password|pass|token)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, "$1$2[redacted]");

export const truncateReason = (text: string, max = MAX_REASON_LENGTH): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

export interface ResendErrorLike {
  name?: string | null;
  message?: string | null;
  statusCode?: number | null;
}

/** 429 o código `rate_limit_exceeded` (límite de peticiones de Resend). */
export const isResendRateLimit = (e: ResendErrorLike): boolean =>
  e.statusCode === 429 || /rate_limit/i.test(e.name ?? "") || /rate limit|too many requests/i.test(e.message ?? "");

/**
 * Un 4xx (salvo 408/429) es un error de configuración o de datos (dominio no
 * verificado, destinatario inválido…): reintentar no lo arregla. El resto
 * (5xx, red, sin código) sí es reintentable.
 */
export const isResendRetryable = (e: ResendErrorLike): boolean => {
  if (isResendRateLimit(e)) return true;
  const code = e.statusCode;
  if (typeof code === "number" && code >= 400 && code < 500 && code !== 408) return false;
  return true;
};

export const resendFailure = (e: ResendErrorLike): Extract<DeliveryResult, { ok: false }> => {
  const status = e.statusCode ? ` (HTTP ${e.statusCode})` : "";
  const reason = truncateReason(
    redactSecrets(`Resend: ${e.name ?? "error"}: ${e.message ?? "sin detalle"}${status}`)
  );
  const rateLimit = isResendRateLimit(e);
  return { ok: false, reason, retryable: isResendRetryable(e), kind: rateLimit ? "rate_limit" : "other" };
};

export const smtpFailure = (err: unknown): Extract<DeliveryResult, { ok: false }> => {
  const message = err instanceof Error ? err.message : String(err);
  return { ok: false, reason: truncateReason(redactSecrets(`SMTP: ${message}`)), retryable: true, kind: "other" };
};

export const noProviderFailure = (): Extract<DeliveryResult, { ok: false }> => ({
  ok: false,
  reason: NO_PROVIDER_REASON,
  retryable: false,
  kind: "no_provider",
});

/** Un adjunto que ya no existe en S3 no aparecerá solo: no tiene caso reintentar. */
export const attachmentFailure = (key: string, err: unknown): Extract<DeliveryResult, { ok: false }> => {
  const e = err as { name?: string; message?: string; status?: number; statusCode?: number; $metadata?: { httpStatusCode?: number } };
  const missing =
    e?.name === "NoSuchKey" ||
    e?.message === "FILE_NOT_FOUND" ||
    e?.status === 404 ||
    e?.statusCode === 404 ||
    e?.$metadata?.httpStatusCode === 404;
  if (missing) {
    return { ok: false, reason: truncateReason(`Adjunto no encontrado: ${key}`), retryable: false, kind: "other" };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    ok: false,
    reason: truncateReason(redactSecrets(`No se pudo descargar el adjunto ${key}: ${message}`)),
    retryable: true,
    kind: "other",
  };
};

/** Agrupa fallidos por motivo (clave normalizada) para el resumen del tablero. */
export const normalizeReason = (reason: string | null): string =>
  (reason ?? "").trim() || "Sin motivo registrado";
