import { test, expect } from "@playwright/test";
import {
  canConfirmReceipt,
  canFulfillOrder,
} from "../../src/modules/muelle/services/muelle-flow";
import { MuelleOrdersService } from "../../src/modules/muelle/services/muelle-orders.service";
import {
  MuelleFulfillDto,
} from "../../src/modules/muelle/models/dto/muelle.dto";

/**
 * Muelle v3 sin base de datos: quién cotiza, cuándo se confirma la recepción,
 * y validación de los DTO nuevos.
 */

const purchasing = { id: "p1", departmentId: "d-sis", isHead: false, isManager: false, isPurchasing: true, isDirection: false };
const head = { id: "h1", departmentId: "d-sis", isHead: true, isManager: false, isPurchasing: false, isDirection: false };
const otherHead = { id: "h2", departmentId: "d-rh", isHead: true, isManager: false, isPurchasing: false, isDirection: false };
const direction = { id: "d1", departmentId: "d-dir", isHead: false, isManager: false, isPurchasing: false, isDirection: true };

test.describe("Muelle · solo Compras genera la orden de compra", () => {
  const authorized = { requesterId: "h1", departmentId: "d-sis", status: "authorized" };
  const input = { purchaseOrderNumber: "OC-2026-0007", supplierName: "Steren", total: 100 };
  const fulfillAs = (actor: object, status = "authorized") => {
    const db = { muellePurchaseOrder: { findUnique: async () => ({ status }) } };
    return new MuelleOrdersService(db as never, {} as never, {} as never, {} as never).fulfill(actor as never, "o1", input);
  };

  test("el servidor rechaza al jefe, al solicitante y a Dirección", async () => {
    for (const actor of [head, otherHead, direction]) {
      expect(canFulfillOrder(actor, authorized)).toBe(false);
      await expect(fulfillAs(actor)).rejects.toMatchObject({ status: 403 });
    }
    expect(canFulfillOrder(purchasing, authorized)).toBe(true);
  });

  test("ni Compras la genera antes de autorizar", async () => {
    await expect(fulfillAs(purchasing, "pending_purchasing")).rejects.toMatchObject({ status: 409 });
  });
});

test.describe("Muelle v3 · recepción", () => {
  const fulfilled = { requesterId: "h1", departmentId: "d-sis", status: "fulfilled" };

  test("el solicitante y el jefe del área confirman; otros no", () => {
    expect(canConfirmReceipt(head, fulfilled)).toBe(true);
    expect(canConfirmReceipt({ ...head, id: "h9" }, fulfilled)).toBe(true);
    expect(canConfirmReceipt(otherHead, fulfilled)).toBe(false);
    expect(canConfirmReceipt(purchasing, fulfilled)).toBe(false);
  });

  test("solo se confirma recepción de una orden comprada", () => {
    expect(canConfirmReceipt(head, { ...fulfilled, status: "authorized" })).toBe(false);
    expect(canConfirmReceipt(head, { ...fulfilled, status: "received" })).toBe(false);
  });
});

test.describe("Muelle v3 · DTO", () => {
  test("generar la orden exige número, proveedor y monto", () => {
    const ok = { purchaseOrderNumber: "OC-2026-0007", supplierName: "Steren", total: 6450 };
    expect(MuelleFulfillDto.safeParse(ok).success).toBe(true);
    expect(MuelleFulfillDto.safeParse({ ...ok, purchaseOrderNumber: "   " }).success).toBe(false);
    expect(MuelleFulfillDto.safeParse({ ...ok, supplierName: "" }).success).toBe(false);
    expect(MuelleFulfillDto.safeParse({ ...ok, total: 0 }).success).toBe(false);
  });
});
