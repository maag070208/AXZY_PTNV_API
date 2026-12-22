import type { Request, Response } from "express";
import { HttpError } from "@core/middlewares/error.middleware";
import {
  MuelleCalendarEventDto,
  MuelleCalendarRangeDto,
  MuelleContactDto,
  MuelleFeedbackCreateDto,
  MuelleFeedbackReviewDto,
  MuelleFeedbackSupportDto,
  MuelleSupplierDto,
  MuelleSupplierUpdateDto,
  MuelleSurveyAnswersDto,
  MuelleSurveyCreateDto,
} from "../models/dto/muelle-v3.dto";
import type { MuelleActor } from "../models/entity/muelle.entity";
import type { MuelleCalendarService } from "../services/muelle-calendar.service";
import type { MuelleFeedbackService } from "../services/muelle-feedback.service";
import type { MuelleHomeService } from "../services/muelle-home.service";
import type { MuelleSuppliersService } from "../services/muelle-suppliers.service";
import type { MuelleSurveysService } from "../services/muelle-surveys.service";

export interface MuelleV3Services {
  suppliers: MuelleSuppliersService;
  calendar: MuelleCalendarService;
  surveys: MuelleSurveysService;
  feedback: MuelleFeedbackService;
  home: MuelleHomeService;
}

const actorOf = (res: Response): MuelleActor => {
  const actor = res.locals.muelleActor as MuelleActor | undefined;
  if (!actor) throw new HttpError(401, "UNAUTHENTICATED");
  return actor;
};

/** Handlers v3 de Muelle: proveedores, calendario, encuestas, buzón, directorio e inicio. */
export class MuelleV3Controller {
  constructor(private readonly services: MuelleV3Services) {}

  // --- Proveedores ------------------------------------------------------------
  listSuppliers = async (req: Request, res: Response) => {
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const all = req.query.all === "1";
    res.json(await this.services.suppliers.list(actorOf(res), q, all));
  };

  createSupplier = async (req: Request, res: Response) => {
    const input = MuelleSupplierDto.parse(req.body);
    res.status(201).json(await this.services.suppliers.create(actorOf(res), input));
  };

  updateSupplier = async (req: Request, res: Response) => {
    const input = MuelleSupplierUpdateDto.parse(req.body);
    res.json(await this.services.suppliers.update(actorOf(res), req.params.id, input));
  };

  // --- Calendario -------------------------------------------------------------
  listEvents = async (req: Request, res: Response) => {
    const range = MuelleCalendarRangeDto.parse(req.query);
    res.json(await this.services.calendar.list(actorOf(res), range.from, range.to));
  };

  createEvent = async (req: Request, res: Response) => {
    const input = MuelleCalendarEventDto.parse(req.body);
    res.status(201).json(await this.services.calendar.create(actorOf(res), input));
  };

  updateEvent = async (req: Request, res: Response) => {
    const input = MuelleCalendarEventDto.parse(req.body);
    res.json(await this.services.calendar.update(actorOf(res), req.params.id, input));
  };

  removeEvent = async (req: Request, res: Response) => {
    await this.services.calendar.remove(actorOf(res), req.params.id);
    res.status(204).end();
  };

  // --- Encuestas --------------------------------------------------------------
  listSurveys = async (_req: Request, res: Response) => {
    res.json(await this.services.surveys.list(actorOf(res)));
  };

  createSurvey = async (req: Request, res: Response) => {
    const input = MuelleSurveyCreateDto.parse(req.body);
    res.status(201).json(await this.services.surveys.create(actorOf(res), input));
  };

  getSurvey = async (req: Request, res: Response) => {
    res.json(await this.services.surveys.get(actorOf(res), req.params.id));
  };

  answerSurvey = async (req: Request, res: Response) => {
    const input = MuelleSurveyAnswersDto.parse(req.body);
    await this.services.surveys.respond(actorOf(res), req.params.id, input.answers);
    res.status(201).json({ ok: true });
  };

  surveyResults = async (req: Request, res: Response) => {
    res.json(await this.services.surveys.results(actorOf(res), req.params.id));
  };

  closeSurvey = async (req: Request, res: Response) => {
    await this.services.surveys.close(actorOf(res), req.params.id);
    res.json({ ok: true });
  };

  // --- Buzón ------------------------------------------------------------------
  createFeedback = async (req: Request, res: Response) => {
    const input = MuelleFeedbackCreateDto.parse(req.body);
    res.status(201).json(await this.services.feedback.create(actorOf(res), input));
  };

  createHrFeedback = async (req: Request, res: Response) => {
    const input = MuelleFeedbackCreateDto.parse(req.body);
    res.status(201).json(await this.services.feedback.create(actorOf(res), input, "hr"));
  };

  listFeedback = async (req: Request, res: Response) => {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    res.json(await this.services.feedback.list(actorOf(res), status));
  };

  reviewFeedback = async (req: Request, res: Response) => {
    const input = MuelleFeedbackReviewDto.parse(req.body);
    res.json(await this.services.feedback.review(actorOf(res), req.params.id, input));
  };

  supportFeedback = async (req: Request, res: Response) => {
    const input = MuelleFeedbackSupportDto.parse(req.body);
    res.json(await this.services.feedback.support(actorOf(res), req.params.id, input.supported));
  };

  // --- Directorio e inicio ----------------------------------------------------
  updateContact = async (req: Request, res: Response) => {
    const input = MuelleContactDto.parse(req.body);
    res.json(await this.services.home.updateContact(actorOf(res), req.params.id, input));
  };

  areas = async (_req: Request, res: Response) => {
    res.json(await this.services.home.areas());
  };

  directory = async (req: Request, res: Response) => {
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    res.json(await this.services.home.directory(actorOf(res), q));
  };

  home = async (_req: Request, res: Response) => {
    res.json(await this.services.home.extras(actorOf(res)));
  };
}
