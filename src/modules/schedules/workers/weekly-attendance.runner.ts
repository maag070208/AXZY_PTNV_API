import path from "node:path";
import { Worker } from "node:worker_threads";
import { logger } from "@core/utils/logger";
import type { WeeklyAttendanceReport } from "../models/entity/schedule.entity";

export interface WeeklyAttendanceJob {
  id: number;
  date: string;
}

export type WeeklyAttendanceJobResult = { id: number } & ({ report: WeeklyAttendanceReport } | { error: string });

interface Pending {
  resolve: (report: WeeklyAttendanceReport) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const JOB_TIMEOUT_MS = 30_000;
/** Compilado (`.js`) hay hilo aparte; con ts-node (desarrollo) se calcula en el mismo proceso. */
const COMPILED = __filename.endsWith(".js");

/**
 * Calcula la semana en un hilo aparte. Si el hilo no arranca, se cae o no
 * contesta, usa `inline` en este proceso: más lento para los demás, pero RH
 * nunca se queda sin su reporte. El hilo se vuelve a crear en la siguiente.
 */
export const createWeeklyAttendanceRunner = (
  inline: (date: string) => Promise<WeeklyAttendanceReport>,
  workerFile: string | null = COMPILED ? path.join(__dirname, "weekly-attendance.worker.js") : null
): ((date: string) => Promise<WeeklyAttendanceReport>) => {
  if (!workerFile) return inline;

  const pending = new Map<number, Pending>();
  let worker: Worker | null = null;
  let nextId = 1;

  const settle = (id: number): Pending | undefined => {
    const job = pending.get(id);
    if (job) clearTimeout(job.timer);
    pending.delete(id);
    return job;
  };
  const discard = (dead: Worker, reason: Error): void => {
    if (worker !== dead) return;
    worker = null;
    for (const id of [...pending.keys()]) settle(id)?.reject(reason);
    void dead.terminate();
  };
  const running = (): Worker => {
    if (worker) return worker;
    const created = new Worker(workerFile);
    created.unref();
    created.on("message", (result: WeeklyAttendanceJobResult) => {
      const job = settle(result.id);
      if ("report" in result) job?.resolve(result.report);
      else job?.reject(new Error(result.error));
    });
    created.on("error", (error) => discard(created, error));
    created.on("exit", (code) => discard(created, new Error(`exit code ${code}`)));
    worker = created;
    return created;
  };

  return async (date) => {
    try {
      return await new Promise<WeeklyAttendanceReport>((resolve, reject) => {
        const target = running();
        const id = nextId++;
        const timer = setTimeout(() => discard(target, new Error("timeout")), JOB_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        target.postMessage({ id, date } satisfies WeeklyAttendanceJob);
      });
    } catch (error) {
      logger.error(`Weekly attendance worker failed; computing in the main process: ${error}`);
      return inline(date);
    }
  };
};
