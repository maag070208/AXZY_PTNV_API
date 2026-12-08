import { test, expect } from "@playwright/test";
import {
  attachmentFailure,
  noProviderFailure,
  normalizeReason,
  redactSecrets,
  resendFailure,
  smtpFailure,
  truncateReason,
} from "../../src/core/services/mail-errors";

/** Clasificación pura de errores de entrega de correo. Sin red ni BD. */

test.describe("resendFailure", () => {
  test("429 es rate limit y reintentable", () => {
    const r = resendFailure({ name: "rate_limit_exceeded", message: "Too many requests", statusCode: 429 });
    expect(r.kind).toBe("rate_limit");
    expect(r.retryable).toBe(true);
    expect(r.reason).toContain("Resend: rate_limit_exceeded");
    expect(r.reason).toContain("HTTP 429");
  });

  test("4xx de validación no es reintentable", () => {
    const r = resendFailure({ name: "validation_error", message: "domain not verified", statusCode: 403 });
    expect(r.kind).toBe("other");
    expect(r.retryable).toBe(false);
  });

  test("5xx y errores sin código sí son reintentables", () => {
    expect(resendFailure({ name: "application_error", message: "boom", statusCode: 500 }).retryable).toBe(true);
    expect(resendFailure({ message: "fetch failed" }).retryable).toBe(true);
  });

  test("no filtra la API key", () => {
    const r = resendFailure({ name: "x", message: "API key re_AbCdEf123456_xyz invalid", statusCode: 401 });
    expect(r.reason).not.toContain("re_AbCdEf123456_xyz");
  });
});

test.describe("otros motivos", () => {
  test("sin proveedor no es reintentable", () => {
    const r = noProviderFailure();
    expect(r.kind).toBe("no_provider");
    expect(r.retryable).toBe(false);
    expect(r.reason).toContain("RESEND_API_KEY");
  });

  test("SMTP prefija el motivo y reintenta", () => {
    const r = smtpFailure(new Error("Connection timeout"));
    expect(r.reason).toBe("SMTP: Connection timeout");
    expect(r.retryable).toBe(true);
  });

  test("adjunto inexistente no se reintenta", () => {
    const r = attachmentFailure("docs/a.pdf", { name: "NoSuchKey" });
    expect(r.reason).toBe("Adjunto no encontrado: docs/a.pdf");
    expect(r.retryable).toBe(false);
    expect(attachmentFailure("docs/a.pdf", new Error("ECONNRESET")).retryable).toBe(true);
  });

  test("redactSecrets, truncateReason y normalizeReason", () => {
    expect(redactSecrets("password=hunter2 ok")).toBe("password=[redacted] ok");
    expect(truncateReason("a".repeat(600)).length).toBe(500);
    expect(normalizeReason(null)).toBe("Sin motivo registrado");
    expect(normalizeReason("  x ")).toBe("x");
  });
});
