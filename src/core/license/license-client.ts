import { env } from "@core/config/env.config";
import { logger } from "@core/utils/logger";

/**
 * Verificación de licencia contra la Central (AxzyCentral). El servidor del hotel
 * consulta periódicamente `GET {LICENSE_API_URL}/license` con su código de
 * dispositivo. Si la Central enciende el modo pruebas (`trial: true`), responde
 * `SUSPENDED` o el código fue revocado, la web muestra una marca de agua "versión de prueba" — nada se bloquea.
 *
 * Fail-open a propósito: sin código, la verificación queda apagada (siempre con
 * licencia); si la Central no responde, se conserva el último estado conocido y
 * nunca se activa el modo prueba por una caída de red.
 */

export type LicenseReason = "trial" | "suspended" | "revoked" | "disabled" | null;

export interface PublicLicenseState {
  /** true → la web debe pintar la marca de agua de "versión de prueba". */
  trial: boolean;
  /** Motivo estable, para logs y UI: trial | suspended | revoked | disabled | null. */
  reason: LicenseReason;
  /** Nombre del cliente según la Central, si se conoce. */
  tenant: string | null;
  /** Última verificación exitosa (ISO), o null si todavía no hubo una. */
  checkedAt: string | null;
}

interface CentralLicense {
  status?: string;
  /** Switch "Modo pruebas" de la Central (las versiones viejas no lo mandan). */
  trial?: boolean;
  tenant?: { name?: string };
}

/** Clasifica una respuesta exitosa de la Central. Puro: se prueba sin red. */
export const stateFromCentral = (body: CentralLicense, now: Date): PublicLicenseState => {
  const suspended = String(body.status ?? "").toUpperCase() === "SUSPENDED";
  return {
    trial: suspended || body.trial === true,
    reason: suspended ? "suspended" : body.trial === true ? "trial" : null,
    tenant: body.tenant?.name ?? null,
    checkedAt: now.toISOString(),
  };
};

// Estado en memoria. Arranca "con licencia" (fail-open) hasta que la Central diga
// lo contrario. Sin código configurado queda "disabled" para siempre.
let state: PublicLicenseState = {
  trial: false,
  reason: env.LICENSE_DEVICE_CODE.trim() ? null : "disabled",
  tenant: null,
  checkedAt: null,
};

/** Estado actual de licencia (lo que lee el endpoint público para la web). */
export const getLicenseState = (): PublicLicenseState => state;

/** Una consulta a la Central. No lanza: cualquier fallo conserva el estado. */
export const pollLicenseOnce = async (now: Date = new Date()): Promise<void> => {
  const code = env.LICENSE_DEVICE_CODE.trim();
  if (!code) {
    state = { trial: false, reason: "disabled", tenant: null, checkedAt: null };
    return;
  }

  const url = `${env.LICENSE_API_URL.replace(/\/+$/, "")}/license`;
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${code}`, "X-App-Version": "puerto-nuevo" },
      signal: controller.signal,
    });

    if (res.status === 401) {
      // Código inválido o revocado: palanca deliberada → modo prueba.
      state = { trial: true, reason: "revoked", tenant: state.tenant, checkedAt: now.toISOString() };
      return;
    }
    if (!res.ok) {
      // Error del lado de la Central (5xx, etc.): no castigar, conservar estado.
      logger.warn(`[license] Central respondió ${res.status}; se conserva el estado anterior`);
      return;
    }

    state = stateFromCentral((await res.json()) as CentralLicense, now);
  } catch (err) {
    // Sin internet / timeout: fail-open, se conserva el último estado conocido.
    logger.warn(`[license] no se pudo consultar la Central; se conserva el estado anterior: ${err}`);
  } finally {
    clearTimeout(abort);
  }
};

let timer: ReturnType<typeof setInterval> | null = null;

/** Arranca el sondeo periódico de licencia (primera consulta inmediata). */
export const startLicensePoller = (): void => {
  if (!env.LICENSE_DEVICE_CODE.trim()) {
    logger.info("[license] sin LICENSE_DEVICE_CODE: verificación de licencia apagada");
    return;
  }
  void pollLicenseOnce();
  if (timer) clearInterval(timer);
  const ms = Number.isFinite(env.LICENSE_POLL_MS) && env.LICENSE_POLL_MS >= 60_000 ? env.LICENSE_POLL_MS : 3_600_000;
  timer = setInterval(() => void pollLicenseOnce(), ms);
  if (typeof timer.unref === "function") timer.unref();
};
