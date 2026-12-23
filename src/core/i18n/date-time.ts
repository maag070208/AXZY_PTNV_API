import { resolveTimezone, resolveTimezoneWithConfig, type TimezoneConfigReader } from "@core/utils/timezone";
import type { Language } from "./index";

/**
 * Fecha y hora legibles para correos y notificaciones, en la zona del hotel
 * (`ACCESS_REPORT_TIMEZONE`, la misma de los reportes). El contenedor corre en
 * UTC: sin zona explícita la hora salía 7 u 8 horas adelantada.
 */

const DATE_LOCALES: Record<Language, string> = { es: "es-MX", en: "en-US" };

let readConfig: TimezoneConfigReader | undefined;

/** Se conecta al arrancar con el lector de `sys_config`. */
export const setSystemTimezoneReader = (reader: TimezoneConfigReader): void => {
  readConfig = reader;
};

export const formatDateTime = async (date: Date, language: Language): Promise<string> => {
  // Un correo no se pierde por no poder leer la configuración: queda la del entorno.
  const timeZone = await resolveTimezoneWithConfig(undefined, readConfig).catch(() => resolveTimezone());
  return date.toLocaleString(DATE_LOCALES[language], { timeZone });
};
