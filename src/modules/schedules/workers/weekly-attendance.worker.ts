import { parentPort } from "node:worker_threads";
import { prismaClient } from "@core/config/database";
import { loadRolesFromDb } from "@core/permissions";
import { TimeClockReportService } from "@modules/time-clock/services/time-clock-report.service";
import { WeeklyAttendanceService } from "../services/weekly-attendance.service";
import type { WeeklyAttendanceJob, WeeklyAttendanceJobResult } from "./weekly-attendance.runner";

/** Hilo aparte: calcula la semana sin ocupar al que atiende las demás consultas. */
const sysConfig = async (key: string): Promise<string | null> =>
  (await prismaClient.sysConfig.findUnique({ where: { key }, select: { value: true } }))?.value ?? null;
const service = new WeeklyAttendanceService(
  prismaClient,
  new TimeClockReportService(prismaClient, sysConfig),
  sysConfig
);

parentPort?.on("message", async ({ id, date }: WeeklyAttendanceJob) => {
  let result: WeeklyAttendanceJobResult;
  try {
    // Los roles viven en memoria por hilo: se leen para que el personal sea el vigente.
    await loadRolesFromDb(prismaClient);
    result = { id, report: await service.report({ date }) };
  } catch (error) {
    result = { id, error: error instanceof Error ? error.message : String(error) };
  }
  parentPort?.postMessage(result);
});
