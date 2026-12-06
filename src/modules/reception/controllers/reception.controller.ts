import { Request, Response } from "express";
import { paginatedTable, parseTableParams } from "@core/utils/table";
import {
  CompanionDto,
  EarlyCheckInDto,
  LateCheckoutDto,
  MoveRoomDto,
  NoShowDto,
  WalkInDto,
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

  walkIn = async (req: Request, res: Response): Promise<void> => {
    const input = WalkInDto.parse(req.body);
    res.status(201).json(await this.service.walkIn(input, actorId(req)));
  };

  listGuests = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.listGuests(req.params.id));
  };

  addGuest = async (req: Request, res: Response): Promise<void> => {
    const input = CompanionDto.parse(req.body);
    res.status(201).json(await this.service.addGuest(req.params.id, input, actorId(req)));
  };

  removeGuest = async (req: Request, res: Response): Promise<void> => {
    await this.service.removeGuest(req.params.id, req.params.guestId, actorId(req));
    res.status(204).send();
  };

  noShow = async (req: Request, res: Response): Promise<void> => {
    const input = NoShowDto.parse(req.body ?? {});
    res.json(await this.service.noShow(req.params.id, input, actorId(req)));
  };

  moveRoom = async (req: Request, res: Response): Promise<void> => {
    const input = MoveRoomDto.parse(req.body);
    res.json(await this.service.moveRoom(req.params.id, input, actorId(req)));
  };

  earlyCheckIn = async (req: Request, res: Response): Promise<void> => {
    const input = EarlyCheckInDto.parse(req.body);
    res.json(await this.service.setEarlyCheckIn(req.params.id, input, actorId(req)));
  };

  lateCheckout = async (req: Request, res: Response): Promise<void> => {
    const input = LateCheckoutDto.parse(req.body);
    res.json(await this.service.setLateCheckout(req.params.id, input, actorId(req)));
  };

  issuePass = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.issuePass(req.params.id, actorId(req)));
  };

  getPass = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.getPass(req.params.code));
  };

  events = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.events(req.params.id));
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
