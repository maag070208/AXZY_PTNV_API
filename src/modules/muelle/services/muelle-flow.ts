import type { MuelleStatus } from "../models/dto/muelle.dto";

/** Estados en los que la orden sigue en firmas (se puede cancelar). */
export const MUELLE_OPEN_STATUSES: MuelleStatus[] = [
  "pending_head",
  "pending_purchasing",
  "pending_direction",
];

/**
 * Estado al que pasa la orden con la firma del paso actual. La ruta es de dos
 * firmas: jefe de área y Gerencia de Compras. `pending_direction` ya no se
 * asigna; las que quedaron ahí las cierra Compras.
 */
export const MUELLE_NEXT_STATUS: Partial<Record<MuelleStatus, MuelleStatus>> = {
  pending_head: "pending_purchasing",
  pending_purchasing: "authorized",
  pending_direction: "authorized",
};

/** Paso de firma que corresponde a cada estado. */
export const MUELLE_STEP_OF_STATUS: Partial<Record<MuelleStatus, "head" | "purchasing">> = {
  pending_head: "head",
  pending_purchasing: "purchasing",
  pending_direction: "purchasing",
};

export interface MuelleActorFlags {
  id?: string;
  departmentId: string | null;
  isHead: boolean;
  isManager: boolean;
  isPurchasing: boolean;
  isDirection: boolean;
}

export interface MuelleOrderRules {
  requesterId: string;
  departmentId: string;
  status: string;
}

/**
 * Jefe o gerente: firman el paso 1 de su área, publican avisos y manuales de
 * su área y piden cotizaciones. Son el mismo nivel de autoridad de área.
 */
export const isAreaApprover = (actor: Pick<MuelleActorFlags, "isHead" | "isManager">): boolean =>
  actor.isHead || actor.isManager;

/**
 * Puede abrir solicitudes de compra. Los empleados sin bandera no: el portal
 * es para todos, pero comprar lo hacen jefes, gerentes, Compras o Dirección.
 */
export const canCreateOrder = (actor: MuelleActorFlags): boolean =>
  Boolean(actor.departmentId) &&
  (isAreaApprover(actor) || actor.isPurchasing || actor.isDirection);

/**
 * Estado inicial de una solicitud: si el solicitante es jefe o gerente de su
 * área, su firma de jefe se registra sola y la orden nace en Compras.
 */
export const initialStatusFor = (actor: MuelleActorFlags): MuelleStatus =>
  isAreaApprover(actor) ? "pending_purchasing" : "pending_head";

/**
 * Historial inicial de una solicitud. Si el solicitante es jefe o gerente, se
 * registra también su firma de jefe en el mismo movimiento (no hay doble captura).
 */
export const creationSignatures = (
  actor: MuelleActorFlags
): { step: "solicitante" | "head"; action: "created" | "approved" }[] => [
  { step: "solicitante", action: "created" },
  ...(isAreaApprover(actor) ? [{ step: "head" as const, action: "approved" as const }] : []),
];

/** Paso que esta persona debe firmar en el estado actual (null si no le toca). */
export const signStepFor = (
  actor: MuelleActorFlags,
  order: Pick<MuelleOrderRules, "status" | "departmentId">
): "head" | "purchasing" | null => {
  if (order.status === "pending_head") {
    return isAreaApprover(actor) && actor.departmentId === order.departmentId ? "head" : null;
  }
  if (order.status === "pending_purchasing" || order.status === "pending_direction") {
    return actor.isPurchasing ? "purchasing" : null;
  }
  return null;
};

export const canFulfillOrder = (actor: MuelleActorFlags, order: MuelleOrderRules): boolean =>
  actor.isPurchasing && order.status === "authorized";

export const canCancelOrder = (actor: MuelleActorFlags, order: MuelleOrderRules): boolean =>
  Boolean(actor.id) &&
  actor.id === order.requesterId &&
  MUELLE_OPEN_STATUSES.includes(order.status as MuelleStatus);

/** Total de la orden: suma de precio × cantidad, redondeado a centavos. */
export const totalOf = (items: { quantity: number; unitPrice?: number | null }[]): number =>
  Math.round(
    (items.reduce((sum, item) => sum + (item.unitPrice ?? 0) * item.quantity, 0) + Number.EPSILON) *
      100
  ) / 100;

/** v3: Compras cotiza y elige solo mientras está en `pending_purchasing`. */
export const canManagePurchaseQuotes = (
  actor: MuelleActorFlags,
  order: Pick<MuelleOrderRules, "status">
): boolean => actor.isPurchasing && order.status === "pending_purchasing";

/** v3: el área confirma que recibió; lo puede hacer el solicitante o un jefe/gerente de esa área. */
export const canConfirmReceipt = (
  actor: MuelleActorFlags,
  order: MuelleOrderRules
): boolean =>
  order.status === "fulfilled" &&
  (actor.id === order.requesterId ||
    (isAreaApprover(actor) && actor.departmentId === order.departmentId));

/** Texto de la firma de Compras al autorizar (v3). */
export const bestOptionText = (supplierName: string, totalPrice: number): string =>
  `Mejor opción: ${supplierName} · $${totalPrice.toFixed(2)}`;

/** Folio `OC-0001`; el número es el consecutivo. */
export const folioOf = (consecutive: number): string => `OC-${String(consecutive).padStart(4, "0")}`;

/** Folio de cotización `CT-0001`. */
export const quotationFolioOf = (consecutive: number): string => `CT-${String(consecutive).padStart(4, "0")}`;

/**
 * Valida el desglose de una opción contra los renglones de la cotización (sin
 * repetidos ni ajenos) y calcula el total. `null` si algún renglón es inválido.
 */
export const priceOptionLines = (
  quotationItems: { id: string; quantity: number }[],
  lines: { quotationItemId: string; unitPrice: number }[]
): number | null => {
  const byId = new Map(quotationItems.map((item) => [item.id, item]));
  const seen = new Set<string>();
  for (const line of lines) {
    if (!byId.has(line.quotationItemId) || seen.has(line.quotationItemId)) return null;
    seen.add(line.quotationItemId);
  }
  return totalOf(
    lines.map((line) => ({ quantity: byId.get(line.quotationItemId)!.quantity, unitPrice: line.unitPrice }))
  );
};
