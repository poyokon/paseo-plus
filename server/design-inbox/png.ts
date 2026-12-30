import { randomInt } from "node:crypto";
import { crc32, inflateSync, deflateSync } from "node:zlib";
import { screenshot } from "../../shared/design-visual";

export function decodeScreenshot(input: unknown) {
  const image = screenshot.safeParse(input);
  if (!image.success) throw new Error("请提交不超过 4 MiB 的 PNG 截图");
  const bytes = Buffer.from(image.data.data, "base64");
  const invalid = new Error("PNG 损坏或格式不支持，请重新截取普通 RGB 截图");
  if (bytes.toString("base64") !== image.data.data || bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw invalid;
  const parts = [bytes.subarray(0, 8)];
  const data: Buffer[] = [];
  let idatClosed = false;
  let width = 0, height = 0, stride = 0, ended = false, count = 0;
  for (let start = 8; start < bytes.length;) {
    if (ended || start + 12 > bytes.length || ++count > 4096) throw invalid;
    const length = bytes.readUInt32BE(start);
    const end = start + length + 12;
    const kind = bytes.toString("latin1", start + 4, start + 8);
    if (end > bytes.length || !/^[a-zA-Z]{2}[A-Z][a-zA-Z]$/.test(kind) ||
      crc32(bytes.subarray(start + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) throw invalid;
    const chunk = bytes.subarray(start + 8, end - 4);
    if (start === 8) {
      if (kind !== "IHDR" || length !== 13 || chunk[8] !== 8 || ![2, 6].includes(chunk[9]) || chunk.readUIntBE(10, 3)) throw invalid;
      width = chunk.readUInt32BE();
      height = chunk.readUInt32BE(4);
      if (!width || !height || width > 8192 || height > 8192 || width * height > 12_000_000) {
        throw new Error("截图尺寸无效，请裁至 1200 万像素以内，长边不超过 8192");
      }
      stride = 1 + width * (chunk[9] === 6 ? 4 : 3);
    } else if (kind === "IDAT") {
      if (idatClosed) throw invalid;
      data.push(chunk);
    } else if (kind === "IEND" && !length && data.length) {
      ended = true;
    } else {
      if (!/^[a-z]/.test(kind) || ["acTL", "fcTL", "fdAT", "tRNS"].includes(kind)) throw invalid;
      if (data.length) idatClosed = true;
    }
    if (/^[A-Z]/.test(kind)) parts.push(bytes.subarray(start, end));
    start = end;
  }
  if (!ended) throw invalid;
  const expected = stride * height;
  try {
    const compressed = Buffer.concat(data);
    const result = inflateSync(compressed, { maxOutputLength: expected, info: true }) as unknown as {
      buffer: Buffer; engine: { bytesWritten: number };
    };
    if (result.engine.bytesWritten !== compressed.length || result.buffer.length !== expected) throw invalid;
    for (let offset = 0; offset < expected; offset += stride) if (result.buffer[offset] > 4) throw invalid;
  } catch { throw invalid; }
  return { width, height, png: Buffer.concat(parts) };
}

function chunk(kind: string, body: Buffer) {
  const bytes = Buffer.alloc(body.length + 12);
  bytes.writeUInt32BE(body.length);
  bytes.write(kind, 4);
  body.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

export function visualChallenge(data: string) {
  const png = Buffer.from(data, "base64");
  const header = png.subarray(16, 29);
  const width = header.readUInt32BE();
  const height = header.readUInt32BE(4);
  if (width < 60 || height < 40) throw new Error("截图过小，无法核验视觉能力");
  const channels = header[9] === 6 ? 4 : 3;
  const stride = width * channels + 1;
  const compressed: Buffer[] = [];
  for (let start = 33; start < png.length - 12;) {
    const end = start + 12 + png.readUInt32BE(start);
    compressed.push(png.subarray(start + 8, end - 4));
    start = end;
  }
  const rows = inflateSync(Buffer.concat(compressed), { maxOutputLength: stride * height });
  const colors = { 红: 0xff0000, 黄: 0xffff00, 蓝: 0x0000ff, 绿: 0x00ff00, 黑: 0, 白: 0xffffff };
  const sequence = Object.entries(colors);
  for (let i = sequence.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [sequence[i], sequence[j]] = [sequence[j], sequence[i]];
  }
  const extra = Math.max(12, Math.ceil(height / 16));
  const footer = Buffer.alloc(stride * extra, 255);
  footer[0] = 0;
  for (let x = 0; x < width; x++) footer.writeUIntBE(sequence[Math.floor(x * 6 / width)][1], 1 + x * channels, 3);
  for (let y = 1; y < extra; y++) footer.copy(footer, y * stride, 0, stride);
  header.writeUInt32BE(height + extra, 4);
  return {
    answer: sequence.map(([name]) => name).join(""),
    data: Buffer.concat([png.subarray(0, 8), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.concat([rows, footer]), { level: 1 })),
      chunk("IEND", Buffer.alloc(0))]).toString("base64"),
  };
}
