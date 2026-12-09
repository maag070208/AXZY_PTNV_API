import { test, expect } from "@playwright/test";
import { shouldAutoEnroll, runAutoEnroll } from "../../src/modules/time-clock/services/clock-auto-enroll";

test("shouldAutoEnroll: todo el que tenga número de empleado, sea cual sea su rol", () => {
  expect(shouldAutoEnroll({ role: "EMPLOYEE", employeeNumber: "123" })).toBe(true);
  expect(shouldAutoEnroll({ role: "ADMIN", employeeNumber: "123" })).toBe(true);
  expect(shouldAutoEnroll({ role: "EMPLOYEE", employeeNumber: " " })).toBe(false);
  expect(shouldAutoEnroll({ role: "ADMIN", employeeNumber: null })).toBe(false);
});

test("runAutoEnroll: no lanza ante error ni timeout", async () => {
  const failed = await runAutoEnroll(async () => { throw new Error("x"); });
  expect(failed.results[0].ok).toBe(false);
  const slow = await runAutoEnroll(() => new Promise(() => undefined), 20);
  expect(slow.results[0].code).toBe("TIME_CLOCK_TIMEOUT");
  const ok = await runAutoEnroll(async () => ({ results: [] }));
  expect(ok.results).toEqual([]);
});
