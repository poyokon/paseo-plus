import { crc32, deflateSync, inflateSync } from "node:zlib";

export function chunk(kind: string, bytes: Buffer) {
  const result = Buffer.alloc(bytes.length + 12);
  result.writeUInt32BE(bytes.length);
  result.write(kind, 4);
  bytes.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

export function sidebar(right = false, filter = 0) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(320);
  header.writeUInt32BE(200, 4);
  header.set([8, 2], 8);
  const raw = Buffer.alloc(961 * 200, 245);
  for (let y = 0; y < 200; y++) {
    const offset = y * 961;
    raw[offset] = filter;
    const start = offset + 1 + (right ? 720 : 0);
    raw.fill(right ? 120 : 36, start, start + 240);
    if (y % 40 < 12) raw.fill(220, start + 36, start + 204);
  }
  return { mimeType: "image/png" as const, data: Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64") };
}

export function answerFromPixels(data: string) {
  const png = Buffer.from(data.split(",")[1], "base64");
  const raw = inflateSync(png.subarray(41, -16));
  const colors = new Map([[0xff0000, "红"], [0xffff00, "黄"], [0x0000ff, "蓝"], [0x00ff00, "绿"], [0, "黑"], [0xffffff, "白"]]);
  return Array.from({ length: 6 }, (_, i) => colors.get(raw.readUIntBE(raw.length - 960 + 3 * (25 + 53 * i), 3))).join("");
}
