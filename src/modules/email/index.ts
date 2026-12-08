import { prismaClient } from "@core/config/database";
import type { AuditLogger } from "@modules/users/services/user.service";
import { EmailLogService } from "./services/email-log.service";
import { EmailLogController } from "./controllers/email-log.controller";
import { createEmailLogRoutes } from "./routes/email-log.routes";

export { EmailLogService } from "./services/email-log.service";

export const createEmailModule = (audit?: AuditLogger) => {
  const service = new EmailLogService(prismaClient, audit);
  const controller = new EmailLogController(service);
  return { router: createEmailLogRoutes(controller), service };
};

export default createEmailModule;