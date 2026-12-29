import { test, expect } from "@playwright/test";
import { stateFromCentral } from "../../src/core/license/license-client";

/** La Central manda: ACTIVE → con licencia; SUSPENDED → marca de agua. */

const now = new Date("2026-12-28T20:00:00Z");

test.describe("stateFromCentral", () => {
  test("ACTIVE no activa el modo prueba", () => {
    const s = stateFromCentral({ status: "ACTIVE", tenant: { name: "Hotel Puerto Nuevo" } }, now);
    expect(s.trial).toBe(false);
    expect(s.reason).toBeNull();
    expect(s.tenant).toBe("Hotel Puerto Nuevo");
    expect(s.checkedAt).toBe(now.toISOString());
  });

  test("SUSPENDED activa el modo prueba", () => {
    const s = stateFromCentral({ status: "SUSPENDED", tenant: { name: "Hotel Puerto Nuevo" } }, now);
    expect(s.trial).toBe(true);
    expect(s.reason).toBe("suspended");
  });

  test("el switch de modo pruebas activa la marca sin suspender", () => {
    const s = stateFromCentral({ status: "ACTIVE", trial: true }, now);
    expect(s.trial).toBe(true);
    expect(s.reason).toBe("trial");
    expect(stateFromCentral({ status: "ACTIVE", trial: false }, now).trial).toBe(false);
  });

  test("un estado desconocido no activa el modo prueba (fail-open)", () => {
    expect(stateFromCentral({}, now).trial).toBe(false);
    expect(stateFromCentral({ status: "WHATEVER" }, now).trial).toBe(false);
  });
});
