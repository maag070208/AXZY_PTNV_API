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
 * su área y piden requisiciones. Son el mismo nivel de autoridad de área.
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

/** Total de la requisición: suma de precio × cantidad, redondeado a centavos. */
export const totalOf = (items: { quantity: number; unitPrice?: number | null }[]): number =>
  Math.round(
    (items.reduce((sum, item) => sum + (item.unitPrice ?? 0) * item.quantity, 0) + Number.EPSILON) *
      100
  ) / 100;

/** v3: el área confirma que recibió; lo puede hacer el solicitante o un jefe/gerente de esa área. */
export const canConfirmReceipt = (
  actor: MuelleActorFlags,
  order: MuelleOrderRules
): boolean =>
  order.status === "fulfilled" &&
  (actor.id === order.requesterId ||
    (isAreaApprover(actor) && actor.departmentId === order.departmentId));

/** Folio de requisición `RQ-0001`. Las anteriores conservan su `OC-`; el consecutivo es uno solo. */
export const folioOf = (consecutive: number): string => `RQ-${String(consecutive).padStart(4, "0")}`;

/** Paso del seguimiento que falta por hacer: firma, autorización, generar la orden o recibir. */
export type MuellePendingStep = "head" | "purchasing" | "order" | "receipt";

export const pendingStepOf = (status: string): MuellePendingStep | null => {
  if (status === "authorized") return "order";
  if (status === "fulfilled") return "receipt";
  return MUELLE_STEP_OF_STATUS[status as MuelleStatus] ?? null;
};

/** Paso con el que "Pedir avance" queda en el historial; no cuenta como avance de la requisición. */
export const REMINDER_STEP = "reminder";
const REMINDER_EVERY_MS = 24 * 60 * 60 * 1000;

/** Cuándo empezó el paso actual: el último movimiento que no sea un recordatorio. */
export const stepSinceOf = (createdAt: Date, signatures: { step: string; createdAt: Date }[]): Date =>
  signatures
    .filter((signature) => signature.step !== REMINDER_STEP)
    .reduce((latest, signature) => (signature.createdAt > latest ? signature.createdAt : latest), createdAt);

/**
 * El solicitante o el jefe del área piden avance cuando la requisición está en
 * manos de alguien más, una vez cada 24 horas.
 */
export const canRequestProgress = (
  actor: MuelleActorFlags,
  order: MuelleOrderRules,
  signatures: { step: string; createdAt: Date }[],
  now = Date.now()
): boolean => {
  const step = pendingStepOf(order.status);
  if (!step || step === "receipt") return false;
  const concerned =
    actor.id === order.requesterId || (isAreaApprover(actor) && actor.departmentId === order.departmentId);
  if (!concerned || signStepFor(actor, order) || canFulfillOrder(actor, order)) return false;
  return !signatures.some(
    (signature) => signature.step === REMINDER_STEP && now - signature.createdAt.getTime() < REMINDER_EVERY_MS
  );
};
