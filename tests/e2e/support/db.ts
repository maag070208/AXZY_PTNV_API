import { PrismaClient } from "@prisma/client";
import { E2E, E2E_PREFIX } from "./env";

/**
 * Cliente Prisma para verificar en la base lo que la API no expone por HTTP
 * (estado de cada unidad física, `devuelto` de un detalle de préstamo, status
 * de un movimiento) y para limpiar al terminar.
 */
export const db = new PrismaClient();

/** Ids de todo lo que la suite haya creado, resuelto desde el prefijo. */
const scopeE2E = async () => {
  const types = await db.deviceType.findMany({
    where: { code: { startsWith: E2E_PREFIX } },
    select: { id: true },
  });
  const typeIds = types.map((t) => t.id);
  if (typeIds.length === 0) {
    return { typeIds: [], deviceIds: [], unitIds: [], loanIds: [], movementIds: [] };
  }

  const devices = await db.device.findMany({
    where: { typeId: { in: typeIds } },
    select: { id: true },
  });
  const deviceIds = devices.map((d) => d.id);

  const units = await db.deviceUnit.findMany({
    where: { deviceId: { in: deviceIds } },
    select: { id: true },
  });

  const loanItems = await db.loanItem.findMany({
    where: { deviceId: { in: deviceIds } },
    select: { loanId: true },
  });

  const movementItems = await db.movementItem.findMany({
    where: { deviceId: { in: deviceIds } },
    select: { movementId: true },
  });

  return {
    typeIds,
    deviceIds,
    unitIds: units.map((u) => u.id),
    loanIds: [...new Set(loanItems.map((p) => p.loanId))],
    movementIds: [...new Set(movementItems.map((m) => m.movementId))],
  };
};

/**
 * Borra los residuos del módulo de control de acceso que dejó una corrida
 * cortada: eventos con `clientEventId` del prefijo E2E y sus audit_logs, más
 * los sitios E2E de prueba (nunca el sitio demo persistente). Los datos reales
 * del cliente no se tocan porque el alcance sale del prefijo `E2E`.
 */
export const clearAccessE2E = async (): Promise<{ events: number; sites: number }> => {
  const events = await db.accessEvent.findMany({
    where: { clientEventId: { startsWith: `${E2E_PREFIX}-` } },
    select: { id: true },
  });
  const eventIds = events.map((e) => e.id);
  if (eventIds.length > 0) {
    await db.auditLog.deleteMany({
      where: { entityType: "AccessEvent", entityId: { in: eventIds } },
    });
    await db.accessEvent.deleteMany({ where: { id: { in: eventIds } } });
  }

  const sites = await db.site.deleteMany({
    where: { code: { startsWith: E2E_PREFIX }, NOT: { code: E2E.demoSite.code } },
  });

  return { events: eventIds.length, sites: sites.count };
};

/**
 * Borra los residuos del módulo de tickets que dejó una corrida cortada:
 * tickets con título `E2E …`, sus asignaciones/comentarios/historial (en
 * cascada), las notificaciones ligadas y los correos de la cola, más las
 * categorías `E2E …` que ya no tengan tickets. Los datos reales del cliente no
 * se tocan porque el alcance sale del prefijo `E2E`.
 *
 * Orden seguro de llaves foráneas: notifications/email_logs → tickets (cascada)
 * → categorías. `email_logs` se resuelve por `entityId` (el ticket/la tarea) y,
 * como respaldo, por el asunto `E2E ` para los tickets ya borrados físicamente.
 */
export const clearTicketsE2E = async (): Promise<{ tickets: number; categories: number }> => {
  const tickets = await db.ticket.findMany({
    where: { title: { startsWith: E2E_PREFIX } },
    select: { id: true },
  });
  const ticketIds = tickets.map((t) => t.id);

  // Sin tickets E2E: sólo puede quedar alguna categoría huérfana de una corrida
  // que se cortó entre el borrado de tickets y el de categorías.
  if (ticketIds.length === 0) {
    const categories = await db.ticketCategory.deleteMany({
      where: { name: { startsWith: E2E_PREFIX }, tickets: { none: {} } },
    });
    return { tickets: 0, categories: categories.count };
  }

  // Las asignaciones se resuelven ANTES de borrar los tickets (el delete del
  // ticket las cascadea y ya no habría cómo referenciarlas en email_logs).
  const assignments = await db.ticketAssignment.findMany({
    where: { ticketId: { in: ticketIds } },
    select: { id: true },
  });
  const assignmentIds = assignments.map((a) => a.id);

  await db.notification.deleteMany({
    where: {
      OR: [
        { ticketId: { in: ticketIds } },
        // Respaldo para tickets ya borrados físicamente en una corrida previa:
        // la notificación conserva el título del ticket (`… "E2E …"`).
        { ticketId: { not: null }, title: { contains: `${E2E_PREFIX} ` } },
      ],
    },
  });
  await db.emailLog.deleteMany({
    where: {
      OR: [
        { entityType: "Ticket", entityId: { in: ticketIds } },
        { entityType: "TicketAssignment", entityId: { in: assignmentIds } },
        { action: { startsWith: "ticket." }, subject: { contains: `${E2E_PREFIX} ` } },
      ],
    },
  });

  // Cascadea TicketAssignment / TicketComment / TicketHistory / TicketAttachment.
  await db.ticket.deleteMany({ where: { id: { in: ticketIds } } });

  const categories = await db.ticketCategory.deleteMany({
    where: { name: { startsWith: E2E_PREFIX }, tickets: { none: {} } },
  });

  return { tickets: ticketIds.length, categories: categories.count };
};

/**
 * Borra los residuos del almacén de cocina que dejó una corrida cortada:
 * facturas → movimientos → órdenes de compra → lotes → artículos →
 * categorías/unidades/proveedores `E2E`. Los datos reales del cliente no se
 * tocan porque el alcance sale del prefijo `E2E`.
 */
export const clearKitchenE2E = async (): Promise<{ items: number }> => {
  const items = await db.kitchenItem.findMany({
    where: { code: { startsWith: E2E_PREFIX } },
    select: { id: true },
  });
  const itemIds = items.map((i) => i.id);
  if (itemIds.length > 0) {
    const invoiceLines = await db.supplierInvoiceLine.findMany({
      where: { itemId: { in: itemIds } },
      select: { invoiceId: true },
    });
    const invoiceIds = [...new Set(invoiceLines.map((l) => l.invoiceId))];
    const poLines = await db.purchaseOrderLine.findMany({
      where: { itemId: { in: itemIds } },
      select: { purchaseOrderId: true },
    });
    const poIds = [...new Set(poLines.map((l) => l.purchaseOrderId))];

    // Rastro y cola de correo de las OC/facturas E2E (entityId es string libre,
    // sin FK): se borran antes que las OC para no dejar huérfanos.
    await db.emailLog.deleteMany({ where: { entityType: "PurchaseOrder", entityId: { in: poIds } } });
    await db.auditLog.deleteMany({ where: { entityType: "PurchaseOrder", entityId: { in: poIds } } });
    await db.auditLog.deleteMany({ where: { entityType: "SupplierInvoice", entityId: { in: invoiceIds } } });

    await db.supplierInvoiceLine.deleteMany({ where: { itemId: { in: itemIds } } });
    await db.supplierInvoice.deleteMany({ where: { id: { in: invoiceIds } } });

    await db.purchaseOrderLine.deleteMany({ where: { itemId: { in: itemIds } } });
    await db.purchaseOrder.deleteMany({ where: { id: { in: poIds } } });

    const movementLines = await db.kitchenMovementLine.findMany({
      where: { itemId: { in: itemIds } },
      select: { movementId: true },
    });
    const movementIds = [...new Set(movementLines.map((l) => l.movementId))];
    await db.kitchenMovementLine.deleteMany({ where: { itemId: { in: itemIds } } });
    await db.kitchenMovement.deleteMany({ where: { id: { in: movementIds } } });
    await db.kitchenLot.deleteMany({ where: { itemId: { in: itemIds } } });
    await db.kitchenItem.deleteMany({ where: { id: { in: itemIds } } });
  }

  // Solo las que ya no tiene nadie: una referencia viva (un artículo que quedó de
  // una corrida a medias) haría fallar la limpieza completa por llave foránea.
  await db.kitchenCategory.deleteMany({ where: { name: { startsWith: E2E_PREFIX }, items: { none: {} } } });
  await db.kitchenUnit.deleteMany({ where: { code: { startsWith: E2E_PREFIX }, items: { none: {} } } });
  await db.supplier.deleteMany({ where: { name: { startsWith: E2E_PREFIX } } });
  await db.costCenter.deleteMany({ where: { code: { startsWith: E2E_PREFIX } } });

  return { items: itemIds.length };
};

/**
 * Borra todo lo que produjo la suite, en orden seguro de llaves foráneas:
 * devoluciones → préstamos → movimientos → unidades → dispositivos → tipos.
 * Los datos reales del cliente quedan intactos porque el alcance sale del
 * prefijo `E2E` en el tipo de dispositivo.
 */
/**
 * Recepción: reservas y las habitaciones/catálogos que siembra la suite de
 * navegador para el check-in (zona → edificio → tipo → habitación). Todo lleva
 * el prefijo `E2E`; la reserva lo lleva en el huésped, en las notas y en la
 * habitación asignada.
 */
const receptionE2EWhere = {
  OR: [
    { guestName: { startsWith: E2E_PREFIX } },
    { notes: { startsWith: E2E_PREFIX } },
    { room: { is: { number: { startsWith: E2E_PREFIX } } } },
    { roomType: { is: { name: { startsWith: E2E_PREFIX } } } },
  ],
};

/**
 * Cobros de recepción de las reservas E2E: reembolsos → cobros (la FK a la
 * reserva es Restrict) → cajas de prueba (`notes` con prefijo E2E). Los cargos y
 * los datos fiscales se van en cascada con la reserva.
 */
export const clearReceptionPaymentsE2E = async (): Promise<void> => {
  // Un cierre de día de prueba bloquea las escrituras: se borra primero (la fotografía va en cascada).
  await db.nightAudit.deleteMany({ where: { notes: { startsWith: E2E_PREFIX } } });
  const payments = await db.reservationPayment.findMany({
    where: { reservation: { is: receptionE2EWhere } },
    select: { id: true },
  });
  const paymentIds = payments.map((p) => p.id);
  if (paymentIds.length > 0) {
    await db.paymentRefund.deleteMany({ where: { paymentId: { in: paymentIds } } });
    await db.reservationPayment.deleteMany({ where: { id: { in: paymentIds } } });
  }
  // Cajas de prueba: con prefijo en las notas o abiertas por un usuario E2E (sus cobros ya se borraron arriba).
  await db.cashSession.deleteMany({
    where: { OR: [{ notes: { startsWith: E2E_PREFIX } }, { user: { is: { username: { startsWith: "e2e_" } } } }] },
  });
};

export const clearReceptionE2E = async (): Promise<number> => {
  await clearReceptionPaymentsE2E();
  const reservations = await db.reservation.deleteMany({ where: receptionE2EWhere });

  // Los números cortos (p.ej. `E2W-…`) no llevan el prefijo completo: también por tipo E2E.
  const rooms = await db.hotelRoom.findMany({
    where: {
      OR: [{ number: { startsWith: E2E_PREFIX } }, { type: { is: { name: { startsWith: E2E_PREFIX } } } }],
    },
    select: { id: true },
  });
  const roomIds = rooms.map((room) => room.id);
  if (roomIds.length > 0) {
    await db.hotelHousekeepingTask.deleteMany({ where: { roomId: { in: roomIds } } });
    await db.hotelRoomStatusChange.deleteMany({ where: { roomId: { in: roomIds } } });
    await db.hotelRoom.deleteMany({ where: { id: { in: roomIds } } });
  }

  // Tarifas, paquetes, cupos y lista de espera cuelgan de los tipos E2E (FK Restrict): antes que ellos.
  const e2eTypes = { roomType: { is: { name: { startsWith: E2E_PREFIX } } } };
  await db.waitlistEntry.deleteMany({ where: e2eTypes });
  await db.rate.deleteMany({ where: e2eTypes });
  await db.package.deleteMany({ where: e2eTypes });
  await db.roomTypeQuota.deleteMany({ where: e2eTypes });
  await db.cancellationPolicy.deleteMany({ where: { name: { startsWith: E2E_PREFIX } } });
  await db.notification.deleteMany({ where: { type: "RECEPTION_WAITLIST", title: { contains: E2E_PREFIX } } });

  // La zona hija antes que la raíz: el árbol de zonas no cascadea.
  await db.hotelRoomType.deleteMany({ where: { name: { startsWith: E2E_PREFIX } } });
  await db.hotelZone.deleteMany({ where: { name: { startsWith: E2E_PREFIX }, parentId: { not: null } } });
  await db.hotelZone.deleteMany({ where: { name: { startsWith: E2E_PREFIX } } });
  await db.hotelKit.deleteMany({ where: { name: { startsWith: E2E_PREFIX } } });

  return reservations.count;
};

export const clearDataE2E = async (): Promise<{
  types: number;
  devices: number;
  units: number;
  tickets: number;
  categories: number;
}> => {
  await clearAccessE2E();
  await clearKitchenE2E();
  await clearReceptionE2E();
  // Los tickets van antes del early-return de inventario: una corrida de la
  // suite de tickets no crea tipos de dispositivo, así que si se limpiaran
  // después, nunca correrían.
  const tickets = await clearTicketsE2E();

  const { typeIds, deviceIds, unitIds, loanIds, movementIds } = await scopeE2E();
  if (typeIds.length === 0) return { types: 0, devices: 0, units: 0, ...tickets };

  // Devolucion → DevolucionDetalle → DevolucionDetalleUnidad van en cascada,
  // pero DevolucionDetalle apunta a PrestamoDetalle sin cascada: primero éstas.
  await db.loanReturn.deleteMany({ where: { loanId: { in: loanIds } } });
  // Prestamo.movimientoId apunta a Movimiento: los préstamos antes que los movimientos.
  await db.loan.deleteMany({ where: { id: { in: loanIds } } });
  await db.materialOutput.deleteMany({ where: { deviceUnitId: { in: unitIds } } });
  await db.movement.deleteMany({ where: { id: { in: movementIds } } });
  await db.auditLog.deleteMany({ where: { entityId: { in: movementIds } } });
  await db.deviceUnit.deleteMany({ where: { deviceId: { in: deviceIds } } });
  await db.device.deleteMany({ where: { id: { in: deviceIds } } });
  await db.deviceType.deleteMany({ where: { id: { in: typeIds } } });

  return {
    types: typeIds.length,
    devices: deviceIds.length,
    units: unitIds.length,
    ...tickets,
  };
};

/** Conteo de unidades por estado leído directo de la base. */
export const statusesInDb = async (deviceId: string): Promise<Record<string, number>> => {
  const rows = await db.deviceUnit.groupBy({
    by: ["status"],
    where: { deviceId },
    _count: { _all: true },
  });
  return Object.fromEntries(rows.map((f) => [f.status, f._count._all]));
};

/**
 * Borra los dispositivos que dejó la suite de carga masiva, buscados por su
 * marcador de nombre (`E2EIMPORT<run>`). Hace falta un borrado propio porque esa
 * suite puede crear dispositivos bajo el tipo GENÉRICO, que no lleva el prefijo
 * `E2E` y por lo tanto queda fuera del barrido normal de `clearDataE2E`.
 */
export const clearDeviceImportE2E = async (marker: string): Promise<number> => {
  const devices = await db.device.findMany({
    where: { name: { startsWith: marker } },
    select: { id: true },
  });
  const deviceIds = devices.map((d) => d.id);
  if (deviceIds.length === 0) return 0;

  const movementItems = await db.movementItem.findMany({
    where: { deviceId: { in: deviceIds } },
    select: { movementId: true },
  });
  const movementIds = [...new Set(movementItems.map((m) => m.movementId))];

  // Orden seguro de llaves foráneas: movimientos (cascadea sus detalles y
  // unidades) → rastro → unidades → dispositivos.
  await db.movement.deleteMany({ where: { id: { in: movementIds } } });
  await db.auditLog.deleteMany({ where: { entityId: { in: movementIds } } });
  await db.deviceUnit.deleteMany({ where: { deviceId: { in: deviceIds } } });
  await db.device.deleteMany({ where: { id: { in: deviceIds } } });

  return deviceIds.length;
};

