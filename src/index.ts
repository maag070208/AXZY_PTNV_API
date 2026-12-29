import { createApp } from "./app";
import { env as config } from "@core/config/env.config";
import { logger } from "@core/utils/logger";
import { prismaClient } from "@core/config/database";
import { seedPermissionsFromFixtures } from "@core/permissions";
import { seedPoliciesFromFixtures } from "@core/policies";
import { startBackupScheduler } from "@core/backup";
import { startLicensePoller } from "@core/license";
import { startEmailWorker } from "@core/services/email-queue";
import { startHotelPurchaseWorker, startHotelHistoryRetention } from "@modules/hotel-store";
import { startInventoryAuditWorker, startTimeClockWorker, startKitchenAlertsWorker, ensureGenericDeviceType, sysConfigService } from "@modules/api.router";
import {
  DEFAULT_WEEK_START_DAY,
  WEEK_START_DAY_CONFIG_KEY,
} from "@core/utils/timezone";

const app = createApp();

if (process.env.NODE_ENV !== "test") {
  void (async () => {
    // Catálogo y matriz de permisos: la BD manda. Se siembran insert-missing
    // desde los fixtures (sin pisar ediciones) y se cargan en cache. Si falla,
    // la API arranca con catálogo/matriz vacíos: todo queda cerrado (fail-closed).
    try {
      await seedPermissionsFromFixtures(prismaClient);
    } catch (error) {
      logger.error(
        `Could not load the permission catalog/matrix; the API starts without permissions (everything 403): ${error}`
      );
    }

    // Políticas ABAC base: insert-missing por clave y cache del motor. Si falla,
    // el motor arranca sin reglas (las acciones quedan solo con el filtro RBAC).
    try {
      await seedPoliciesFromFixtures(prismaClient);
    } catch (error) {
      logger.error(
        `Could not load the ABAC policies; services start without dynamic policies: ${error}`
      );
    }

    // Primer día de la semana laboral (sys_config.WEEK_START_DAY): insert-missing
    // con default jueves, para que aparezca configurable en el panel admin.
    try {
      await sysConfigService.seedFromValue(
        WEEK_START_DAY_CONFIG_KEY,
        DEFAULT_WEEK_START_DAY,
        "First day of the work week for report ranges (SUNDAY…SATURDAY)"
      );
    } catch (error) {
      logger.error(
        `Could not seed ${WEEK_START_DAY_CONFIG_KEY}; the report ranges fall back to ${DEFAULT_WEEK_START_DAY}: ${error}`
      );
    }

    // Ventana de checadas repetidas del reloj (min): insert-missing con 2.
    try {
      await sysConfigService.seedFromValue(
        "TIME_CLOCK_DUPLICATE_MINUTES",
        "2",
        "Minutes under which two clock punches of the same person count as one (0-30)"
      );
    } catch (error) {
      logger.error(`Could not seed TIME_CLOCK_DUPLICATE_MINUTES; the report falls back to 2: ${error}`);
    }

    // Depósito por toalla prestada (Blancos): insert-missing con 100, editable en el panel de configuración.
    try {
      await sysConfigService.seedFromValue("HOTEL_TOWEL_DEPOSIT", "100", "Deposit per lent towel at hotel points (MXN)");
    } catch (error) {
      logger.error(`Could not seed HOTEL_TOWEL_DEPOSIT; towel loans fall back to 100: ${error}`);
    }

    // Tipo genérico de dispositivos (carga masiva por Excel): insert-missing,
    // sin pisar ediciones. La carga manda ahí las filas sin tipo válido, así
    // que el tipo tiene que existir para poder editar esas filas después.
    try {
      await ensureGenericDeviceType();
    } catch (error) {
      logger.error(
        `Could not seed the generic device type; the Excel upload creates it on demand: ${error}`
      );
    }

    app.listen(config.PORT, "0.0.0.0", () => {
      logger.info(`API running on port ${config.PORT} (${config.NODE_ENV})`);
    });
    // Worker de correo en el mismo proceso: drena la cola PENDING + reintentos
    // con backoff. En E2E se omite (NODE_ENV=test) para no disparar envíos.
    startEmailWorker();
    // Sincronización periódica con los relojes checadores dados de alta (solo lee
    // de los equipos; sin CHECADOR_USER no arranca). La primera corrida de cada
    // reloj trae su historial completo.
    startTimeClockWorker();
    // Auditoría del inventario: al arrancar y cada 24 h; avisa solo si cambia.
    startInventoryAuditWorker();
    // Avisos del almacén de cocina: al arrancar y cada 24 h; avisa solo si cambia.
    startKitchenAlertsWorker();
    // Reposición de blancos: solicitud de bajo mínimo y aviso por cruce, al arrancar y cada 24 h.
    startHotelPurchaseWorker();
    // Purga de historial de Blancos (más de 60 días, solo registros cerrados): al arrancar y cada 24 h.
    startHotelHistoryRetention();
    // Respaldo diario de la base (pg_dump) a BACKUP_HOUR y uno al arrancar si el último tiene más de 24 h. Solo producción con BACKUP_DIR.
    startBackupScheduler();
    // Verificación de licencia contra la Central: modo prueba (marca de agua) si
    // el hotel está suspendido por falta de pago. Apagado sin LICENSE_DEVICE_CODE.
    startLicensePoller();
  })();
}