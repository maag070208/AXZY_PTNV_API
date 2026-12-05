import { Request, Response } from "express";
import { paginatedTable, parseTableParams } from "@core/utils/table";
import {
  ReservationCancelDto,
  ReservationCheckInDto,
  ReservationCreateDto,
  ReservationHoldDto,
  ReservationUpdateDto,
} from "../models/dto/reception.dto";
import type { ReceptionService } from "../services/reception.service";

const actorId = (req: Request): string => req.user!.id;

export class ReceptionController {
  constructor(private readonly service: ReceptionService) {}

  table = async (req: Request, res: Response): Promise<void> => {
    const params = parseTableParams(req.body);
    const { data, total } = await this.service.table(params);
    res.json(paginatedTable(params, data, total));
  };

  get = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.getById(req.params.id));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const input = ReservationCreateDto.parse(req.body);
    res.status(201).json(await this.service.create(input, actorId(req)));
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const input = ReservationUpdateDto.parse(req.body);
    res.json(await this.service.update(req.params.id, input, actorId(req)));
  };

  checkIn = async (req: Request, res: Response): Promise<void> => {
    const input = ReservationCheckInDto.parse(req.body);
    res.json(await this.service.checkIn(req.params.id, input, actorId(req)));
  };

  checkOut = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.checkOut(req.params.id, actorId(req)));
  };

  hold = async (req: Request, res: Response): Promise<void> => {
    const input = ReservationHoldDto.parse(req.body);
    res.json(await this.service.hold(req.params.id, input, actorId(req)));
  };

  confirm = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.confirm(req.params.id, actorId(req)));
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    const input = ReservationCancelDto.parse(req.body ?? {});
    res.json(await this.service.cancel(req.params.id, input, actorId(req)));
  };

  roomTypes = async (_req: Request, res: Response): Promise<void> => {
    res.json(await this.service.roomTypes());
  };

  dashboard = async (req: Request, res: Response): Promise<void> => {
    const date = typeof req.query.date === "string" && req.query.date !== "" ? req.query.date : null;
    res.json(await this.service.dashboard(date));
  };

  availableRooms = async (req: Request, res: Response): Promise<void> => {
    const from = typeof req.query.from === "string" && req.query.from !== "" ? req.query.from : null;
    const to = typeof req.query.to === "string" && req.query.to !== "" ? req.query.to : null;
    res.json(await this.service.availableRooms(from, to));
  };
}
