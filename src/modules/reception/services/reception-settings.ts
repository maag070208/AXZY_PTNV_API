import type { Prisma } from "@prisma/client";
import type { ReceptionSettingsRow } from "../models/entity/reception-rates.entity";

type Tx = Prisma.TransactionClient;

export const SETTINGS_ID = "default";

/** Ajustes de recepción (fila única "default"); si la fila no existe se crea con los valores por defecto. */
export const getSettings = async (db: Tx): Promise<ReceptionSettingsRow> => {
  const row = await db.receptionSettings.upsert({
    where: { id: SETTINGS_ID },
    create: { id: SETTINGS_ID },
    update: {},
  });
  return {
    occupancyAlertPercent: row.occupancyAlertPercent,
    waitlistHoldMinutes: row.waitlistHoldMinutes,
    updatedAt: row.updatedAt.toISOString(),
  };
};
