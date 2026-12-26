import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const name = Buffer.from(type);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([len, name, data, crc]);
}

function png(size, paint) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const row = y * (size * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x += 1) {
      const [r, g, b, a] = paint(x, y, size);
      const i = row + 1 + x * 4;
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
      raw[i + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function ecgY(t) {
  const p = ((t % 1) + 1) % 1;
  const gauss = (x, mu, sigma, amp) => amp * Math.exp(-0.5 * ((x - mu) / sigma) ** 2);
  return (
    gauss(p, 0.17, 0.026, 0.13) -
    gauss(p, 0.352, 0.009, 0.18) +
    gauss(p, 0.398, 0.01, 1) -
    gauss(p, 0.444, 0.012, 0.3) +
    gauss(p, 0.64, 0.046, 0.22)
  );
}

function paintIcon(x, y, size) {
  const nx = x / (size - 1);
  const ny = y / (size - 1);
  const wave = 0.52 - ecgY(nx * 1.15) * 0.28;
  const dist = Math.abs(ny - wave);
  const thickness = size >= 180 ? 0.018 : 0.045;
  if (dist < thickness) return [220, 31, 58, 255];
  if (dist < thickness * 2.2) return [120, 18, 32, 255];
  return [9, 9, 9, 255];
}

function write(file, size) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, png(size, paintIcon));
}

write(path.join(root, "public", "icons", "icon-192.png"), 192);
write(path.join(root, "public", "icons", "icon-512.png"), 512);
write(path.join(root, "public", "icons", "apple-touch-icon.png"), 180);
write(path.join(root, "desktop", "assets", "icon.png"), 512);
write(path.join(root, "desktop", "assets", "tray.png"), 32);
write(path.join(root, "desktop", "assets", "tray-32.png"), 32);
console.log("icons written");
