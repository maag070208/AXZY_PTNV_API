import { Request, Response } from "express";
import { EmailLogService } from "../services/email-log.service";

export class EmailLogController {
  constructor(private readonly svc: EmailLogService) {}

  table = async (req: Request, res: Response) => {
    const data = await this.svc.table(req.body);
    res.json(data);
  };

  retry = async (req: Request, res: Response) => {
    const data = await this.svc.retry(req.params.id);
    res.json(data);
  };

  cancel = async (req: Request, res: Response) => {
    const data = await this.svc.cancel(req.params.id);
    res.json(data);
  };

  failedSummary = async (_req: Request, res: Response) => {
    res.json(await this.svc.failedSummary());
  };

  sendTest = async (req: Request, res: Response) => {
    const user = req.user ? { id: req.user.id, name: (req.user as { name?: string }).name } : undefined;
    res.json(await this.svc.sendTest(req.body, user));
  };

  deleteFailed = async (req: Request, res: Response) => {
    const before = req.query.before ?? (req.body as { before?: unknown } | undefined)?.before;
    const user = req.user ? { id: req.user.id, name: (req.user as { name?: string }).name } : undefined;
    res.json(await this.svc.deleteFailed(before, user));
  };
}
