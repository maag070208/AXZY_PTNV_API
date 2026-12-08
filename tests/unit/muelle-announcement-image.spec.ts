import { test, expect } from "@playwright/test";
import { decodeImage, MAX_IMAGE_BYTES } from "../../src/modules/muelle/services/muelle.utils";
import {
  MuelleAnnouncementCreateDto,
  MuelleAnnouncementUpdateDto,
} from "../../src/modules/muelle/models/dto/muelle.dto";

/** Validación de la imagen de un aviso (sin base de datos ni storage). */

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const png = (extra = 0) => Buffer.concat([PNG_HEAD, Buffer.alloc(extra)]).toString("base64");

test("acepta jpeg/png/webp válidos", () => {
  expect(decodeImage({ base64: png(), name: "a b.png", mime: "image/png" }).mime).toBe("image/png");
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]).toString("base64");
  expect(decodeImage({ base64: jpg, name: "a.jpg", mime: "image/jpeg" }).mime).toBe("image/jpeg");
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]).toString("base64");
  expect(decodeImage({ base64: webp, name: "a.webp", mime: "image/webp" }).mime).toBe("image/webp");
});

test("rechaza tipos no permitidos o contenido que no coincide", () => {
  expect(() => decodeImage({ base64: png(), name: "a.gif", mime: "image/gif" })).toThrow(
    expect.objectContaining({ code: "MUELLE_IMAGE_TYPE_INVALID" })
  );
  expect(() => decodeImage({ base64: png(), name: "a.jpg", mime: "image/jpeg" })).toThrow(
    expect.objectContaining({ code: "MUELLE_IMAGE_TYPE_INVALID" })
  );
});

test("rechaza imágenes de más de 5 MB decodificados", () => {
  expect(() =>
    decodeImage({ base64: png(MAX_IMAGE_BYTES), name: "a.png", mime: "image/png" })
  ).toThrow(expect.objectContaining({ code: "MUELLE_IMAGE_TOO_LARGE" }));
});

test("el DTO distingue ausente, null y objeto en la edición", () => {
  expect(MuelleAnnouncementUpdateDto.parse({ title: "x" }).image).toBeUndefined();
  expect(MuelleAnnouncementUpdateDto.parse({ image: null }).image).toBeNull();
  const image = { base64: "aA==", name: "a.png", mime: "image/png", width: 10, height: 20 };
  expect(MuelleAnnouncementCreateDto.parse({ title: "t", body: "b", image }).image?.width).toBe(10);
});
