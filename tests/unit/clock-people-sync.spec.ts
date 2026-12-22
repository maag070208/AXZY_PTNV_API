import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect } from "@playwright/test";
import { TimeClockPeopleService } from "../../src/modules/time-clock/services/time-clock-people.service";

/** Alta y baja en todos los relojes contra relojes falsos locales (nunca uno real). */

const fakeClock = async (numbers: string[]) => {
  const people = new Set(numbers);
  const calls: string[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0];
      calls.push(path);
      const json = body ? JSON.parse(body) : {};
      let answer: unknown = { statusCode: 1, statusString: "OK" };
      if (path.endsWith("/UserInfo/Search")) {
        const list = [...people].map((n) => ({ employeeNo: n, name: `P${n}` }));
        answer = { UserInfoSearch: { responseStatusStrg: "OK", numOfMatches: list.length, totalMatches: list.length, UserInfo: list } };
      } else if (path.endsWith("/CardInfo/Search")) {
        answer = { CardInfoSearch: { responseStatusStrg: "NO MATCH", numOfMatches: 0, totalMatches: 0 } };
      } else if (path.endsWith("/UserInfo/Delete")) {
        for (const p of json.UserInfoDelCond.EmployeeNoList) people.delete(p.employeeNo);
      } else if (path.endsWith("/UserInfo/Record")) {
        people.add(json.UserInfo.employeeNo);
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { people, calls, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
};

const serviceFor = (clocks: Array<{ serialNumber: string; url: string; countsAttendance?: boolean }>) => {
  const rows = clocks.map((c) => ({ name: c.serialNumber, countsAttendance: true, writeEnabled: false, ...c }));
  const db = {
    user: { findUnique: async () => ({ name: "Ana", employeeNumber: "7" }) },
    timeClock: {
      findMany: async () => rows,
      findUnique: async ({ where }: { where: { serialNumber: string } }) => rows.find((r) => r.serialNumber === where.serialNumber),
    },
    timeClockEmployee: { createMany: async () => ({ count: 0 }) },
  };
  return new TimeClockPeopleService(db as never, { user: "u", pass: "p" });
};

test("la baja lee cada reloj una vez, borra donde está e informa el que no responde", async () => {
  const [a, b, off] = [await fakeClock(["7", "8"]), await fakeClock(["8"]), await fakeClock([])];
  off.close();
  try {
    const service = serviceFor([
      { serialNumber: "A", url: a.url },
      { serialNumber: "B", url: b.url },
      { serialNumber: "OFF", url: off.url },
    ]);
    expect((await service.employeeClockBajaAll("ana", "rh")).results).toEqual([
      { serial: "A", name: "A", ok: true },
      { serial: "OFF", name: "OFF", ok: false, code: "TIME_CLOCK_NO_RESPONSE" },
    ]);
    expect([...a.people]).toEqual(["8"]);
    expect(a.calls.filter((c) => c.endsWith("/UserInfo/Search"))).toHaveLength(1);
    expect(b.calls.some((c) => c.endsWith("/Delete"))).toBe(false);
  } finally {
    a.close();
    b.close();
  }
});

test("reactivar con la baja en curso termina con la persona registrada", async () => {
  const a = await fakeClock(["7"]);
  try {
    const service = serviceFor([{ serialNumber: "A", url: a.url }]);
    await Promise.all([service.employeeClockBajaAll("ana", "rh"), service.employeeClockAltaAll("ana", "rh")]);
    expect([...a.people]).toEqual(["7"]);
  } finally {
    a.close();
  }
});
