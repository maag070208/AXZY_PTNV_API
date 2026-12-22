import { test, expect } from "@playwright/test";
import {
  MUELLE_NEXT_STATUS,
  MUELLE_OPEN_STATUSES,
  canCancelOrder,
  canFulfillOrder,
  creationSignatures,
  folioOf,
  initialStatusFor,
  priceOptionLines,
  signStepFor,
  totalOf,
} from "../../src/modules/muelle/services/muelle-flow";
import {
  MuelleOrderCreateDto,
  MuelleOrderRejectDto,
} from "../../src/modules/muelle/models/dto/muelle.dto";

/**
 * Flujo de firmas de Muelle sin base de datos: transiciones, quién firma en
 * cada paso, creación con jefe, total y validaciones de la solicitud.
 */

const head = {
  id: "u-head",
  departmentId: "dept-a",
  isHead: true,
  isPurchasing: false,
  isDirection: false,
};

const purchasing = {
  id: "u-buyer",
  departmentId: "dept-b",
  isHead: false,
  isPurchasing: true,
  isDirection: false,
};

const direction = {
  id: "u-dir",
  departmentId: "dept-c",
  isHead: false,
  isPurchasing: false,
  isDirection: true,
};

const employee = {
  id: "u-emp",
  departmentId: "dept-a",
  isHead: false,
  isPurchasing: false,
  isDirection: false,
};

const orderIn = (status: string, over: Partial<{ requesterId: string; departmentId: string }> = {}) => ({
  requesterId: "u-emp",
  departmentId: "dept-a",
  status,
  ...over,
});

test("la orden nace con jefe solo si el solicitante es jefe de su área", () => {
  expect(initialStatusFor(employee)).toBe("pending_head");
  expect(initialStatusFor(head)).toBe("pending_purchasing");
});

test("la creación con jefe registra la firma de jefe en el mismo movimiento", () => {
  expect(creationSignatures(employee)).toEqual([{ step: "solicitante", action: "created" }]);
  expect(creationSignatures(head)).toEqual([
    { step: "solicitante", action: "created" },
    { step: "head", action: "approved" },
  ]);
});

test("cada estado espera la firma de su paso y solo de esa persona", () => {
  const pendingHead = orderIn("pending_head");
  expect(signStepFor(head, pendingHead)).toBe("head");
  expect(signStepFor({ ...head, departmentId: "dept-z" }, pendingHead)).toBeNull();
  expect(signStepFor(purchasing, pendingHead)).toBeNull();

  expect(signStepFor(purchasing, orderIn("pending_purchasing"))).toBe("purchasing");
  expect(signStepFor(head, orderIn("pending_purchasing"))).toBeNull();

  // Dirección ya no firma; lo que quedó en ese paso lo cierra Compras.
  expect(signStepFor(direction, orderIn("pending_purchasing"))).toBeNull();
  expect(signStepFor(direction, orderIn("pending_direction"))).toBeNull();
  expect(signStepFor(purchasing, orderIn("pending_direction"))).toBe("purchasing");
});

test("no se firma una orden cerrada, autorizada ni rechazada", () => {
  for (const status of ["authorized", "fulfilled", "rejected", "cancelled"]) {
    expect(signStepFor(head, orderIn(status))).toBeNull();
    expect(signStepFor(purchasing, orderIn(status))).toBeNull();
    expect(signStepFor(direction, orderIn(status))).toBeNull();
  }
});

test("la cadena de estados no salta pasos y termina en autorizada", () => {
  expect(MUELLE_NEXT_STATUS.pending_head).toBe("pending_purchasing");
  expect(MUELLE_NEXT_STATUS.pending_purchasing).toBe("authorized");
  expect(MUELLE_NEXT_STATUS.pending_direction).toBe("authorized");
  expect(MUELLE_NEXT_STATUS.fulfilled).toBeUndefined();
  expect(MUELLE_NEXT_STATUS.rejected).toBeUndefined();
});

test("solo el solicitante cancela y solo mientras está en firmas", () => {
  for (const status of MUELLE_OPEN_STATUSES) {
    expect(canCancelOrder(employee, orderIn(status))).toBe(true);
    expect(canCancelOrder({ ...employee, id: "u-otro" }, orderIn(status))).toBe(false);
  }
  expect(canCancelOrder(employee, orderIn("authorized"))).toBe(false);
  expect(canCancelOrder(employee, orderIn("fulfilled"))).toBe(false);
  expect(canCancelOrder(employee, orderIn("rejected"))).toBe(false);
});

test("surtir exige Compras y el estado autorizado", () => {
  expect(canFulfillOrder(purchasing, orderIn("authorized"))).toBe(true);
  expect(canFulfillOrder(purchasing, orderIn("pending_direction"))).toBe(false);
  expect(canFulfillOrder(direction, orderIn("authorized"))).toBe(false);
  expect(canFulfillOrder(employee, orderIn("authorized"))).toBe(false);
});

test("el total suma precio por cantidad y redondea a centavos", () => {
  expect(totalOf([{ quantity: 2, unitPrice: 10 }])).toBe(20);
  expect(totalOf([{ quantity: 3, unitPrice: 0.1 }])).toBe(0.3);
  expect(totalOf([{ quantity: 1, unitPrice: null }])).toBe(0);
  expect(
    totalOf([
      { quantity: 1.5, unitPrice: 100 },
      { quantity: 2, unitPrice: 33.335 },
    ])
  ).toBe(216.67);
});

test("el folio se rellena a cuatro dígitos", () => {
  expect(folioOf(5)).toBe("OC-0005");
  expect(folioOf(1234)).toBe("OC-1234");
  expect(folioOf(0)).toBe("OC-0000");
});

const baseOrder = {
  priority: "Media",
  expenseType: "Operativo",
  requiredDate: null,
  supplier: null,
  justification: "Compra de insumos",
  urgencyReason: null,
  ticketRef: null,
  items: [{ product: "Cloro", sku: null, quantity: 2, unit: "litro", unitPrice: 50 }],
  attachments: [],
};

test("la solicitud exige justificación y al menos un renglón", () => {
  expect(() => MuelleOrderCreateDto.parse({ ...baseOrder, justification: "" })).toThrow();
  expect(() => MuelleOrderCreateDto.parse({ ...baseOrder, items: [] })).toThrow();
  expect(() => MuelleOrderCreateDto.parse({ ...baseOrder, items: [{ ...baseOrder.items[0], quantity: 0 }] })).toThrow();
  expect(() => MuelleOrderCreateDto.parse({ ...baseOrder, items: [{ ...baseOrder.items[0], unitPrice: -1 }] })).toThrow();
  expect(MuelleOrderCreateDto.parse(baseOrder).items).toHaveLength(1);
});

test("prioridad Alta o Urgente exige motivo; Media no", () => {
  expect(() => MuelleOrderCreateDto.parse({ ...baseOrder, priority: "Alta" })).toThrow();
  expect(() =>
    MuelleOrderCreateDto.parse({ ...baseOrder, priority: "Urgente", urgencyReason: "Falla de bomba" })
  ).not.toThrow();
  expect(() => MuelleOrderCreateDto.parse({ ...baseOrder, priority: "Media" })).not.toThrow();
});

test("máximo cinco adjuntos", () => {
  const file = { fileName: "cotizacion.pdf", mimeType: "application/pdf", base64: "aG9sYQ==" };
  expect(() =>
    MuelleOrderCreateDto.parse({ ...baseOrder, attachments: Array.from({ length: 5 }, () => file) })
  ).not.toThrow();
  expect(() =>
    MuelleOrderCreateDto.parse({ ...baseOrder, attachments: Array.from({ length: 6 }, () => file) })
  ).toThrow();
});

test("rechazar exige motivo", () => {
  expect(() => MuelleOrderRejectDto.parse({ comment: "" })).toThrow();
  expect(MuelleOrderRejectDto.parse({ comment: "No hay presupuesto" }).comment).toBe(
    "No hay presupuesto"
  );
});

test("desglose de opción: total, repetidos y renglones ajenos", () => {
  const items = [
    { id: "a", quantity: 2 },
    { id: "b", quantity: 3 },
  ];
  const line = (quotationItemId: string, unitPrice: number) => ({ quotationItemId, unitPrice });
  expect(priceOptionLines(items, [line("a", 10.5), line("b", 1)])).toBe(24);
  expect(priceOptionLines(items, [line("a", 1), line("a", 1)])).toBeNull();
  expect(priceOptionLines(items, [line("z", 1)])).toBeNull();
});
