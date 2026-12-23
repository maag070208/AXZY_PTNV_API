import { test, expect } from "@playwright/test";
import { formatDateTime, setSystemTimezoneReader } from "../../src/core/i18n/date-time";

/** La hora de los correos sale en la zona del hotel, no en la del servidor. */

const at = new Date("2026-12-23T02:30:00Z");

test.describe("formatDateTime", () => {
  test("usa la zona configurada, aunque en UTC ya sea otro día", async () => {
    setSystemTimezoneReader(async () => "America/Tijuana");
    expect(await formatDateTime(at, "es")).toMatch(/^22\/12\/2026, 0?6:30:00/);
    expect(await formatDateTime(at, "en")).toMatch(/^12\/22\/2026, 6:30:00\sPM$/);
  });

  test("respeta el horario de verano", async () => {
    setSystemTimezoneReader(async () => "America/Tijuana");
    expect(await formatDateTime(new Date("2026-07-01T20:00:00Z"), "en")).toMatch(/^7\/1\/2026, 1:00:00\sPM$/);
  });

  test("si la configuración no responde, usa la del entorno", async () => {
    const previous = process.env.ACCESS_REPORT_TIMEZONE;
    process.env.ACCESS_REPORT_TIMEZONE = "America/Tijuana";
    setSystemTimezoneReader(async () => {
      throw new Error("sin base");
    });
    expect(await formatDateTime(at, "en")).toMatch(/^12\/22\/2026, 6:30:00\sPM$/);
    if (previous === undefined) delete process.env.ACCESS_REPORT_TIMEZONE;
    else process.env.ACCESS_REPORT_TIMEZONE = previous;
  });
});
