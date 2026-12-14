import { test, expect } from "@playwright/test";
import {
  bestOptionText,
  canConfirmReceipt,
  canManagePurchaseQuotes,
} from "../../src/modules/muelle/services/muelle-flow";
import {
  MuelleFulfillDto,
  MuellePurchaseQuoteCreateDto,
} from "../../src/modules/muelle/models/dto/muelle.dto";

/**
 * Muelle v3 sin base de datos: quién cotiza, cuándo se confirma la recepción,
 * texto de la firma "Mejor opción" y validación de los DTO nuevos.
 */

const purchasing = { id: "p1", departmentId: "d-sis", isHead: false, isManager: false, isPurchasing: true, isDirection: false };
const head = { id: "h1", departmentId: "d-sis", isHead: true, isManager: false, isPurchasing: false, isDirection: false };
const otherHead = { id: "h2", departmentId: "d-rh", isHead: true, isManager: false, isPurchasing: false, isDirection: false };
const direction = { id: "d1", departmentId: "d-dir", isHead: false, isManager: false, isPurchasing: false, isDirection: true };

const order = { requesterId: "h1", departmentId: "d-sis", status: "pending_purchasing" };

test.describe("Muelle v3 · cotizaciones dentro de la requisición", () => {
  test("solo Compras cotiza, y solo en pending_purchasing", () => {
    expect(canManagePurchaseQuotes(purchasing, order)).toBe(true);
    expect(canManagePurchaseQuotes(purchasing, { status: "pending_head" })).toBe(false);
    expect(canManagePurchaseQuotes(purchasing, { status: "pending_direction" })).toBe(false);
    expect(canManagePurchaseQuotes(head, order)).toBe(false);
    expect(canManagePurchaseQuotes(direction, order)).toBe(false);
  });

  test("la firma de Compras guarda la mejor opción con monto a dos decimales", () => {
    expect(bestOptionText("Office Depot", 5980)).toBe("Mejor opción: Office Depot · $5980.00");
    expect(bestOptionText("Steren", 6450.5)).toBe("Mejor opción: Steren · $6450.50");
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
  test("la cotización exige proveedor y monto positivo", () => {
    expect(MuellePurchaseQuoteCreateDto.safeParse({ supplierName: "Steren", totalPrice: 6450 }).success).toBe(true);
    expect(MuellePurchaseQuoteCreateDto.safeParse({ supplierName: "", totalPrice: 6450 }).success).toBe(false);
    expect(MuellePurchaseQuoteCreateDto.safeParse({ supplierName: "Steren", totalPrice: 0 }).success).toBe(false);
    expect(MuellePurchaseQuoteCreateDto.safeParse({ supplierName: "Steren", totalPrice: 10, deliveryDays: -1 }).success).toBe(false);
  });

  test("el Nº de OC es obligatorio al comprar", () => {
    expect(MuelleFulfillDto.safeParse({}).success).toBe(false);
    expect(MuelleFulfillDto.safeParse({ purchaseOrderNumber: "   " }).success).toBe(false);
    expect(MuelleFulfillDto.safeParse({ purchaseOrderNumber: "OC-2026-0007" }).success).toBe(true);
  });
});
