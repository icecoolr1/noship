// No-Ship 应用图标：与侧边栏 .brand-mark 同一设计（Gemini 蓝紫红渐变圆角方块 + 中心暗色圆），
// 纯 Node 绘制 PNG（SDF 抗锯齿），再用 macOS 自带 sips / iconutil 生成 .icns，无第三方依赖。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const STOPS = [
  [0, [0x42, 0x85, 0xf4]],
  [0.55, [0x9b, 0x72, 0xcb]],
  [1, [0xd9, 0x65, 0x70]],
];
const CORE = [0x10, 0x11, 0x13];

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function gradient(t) {
  for (let i = 1; i < STOPS.length; i++) {
    const [t1, c1] = STOPS[i];
    const [t0, c0] = STOPS[i - 1];
    if (t <= t1) {
      const k = (t - t0) / (t1 - t0);
      return c0.map((c, j) => c + (c1[j] - c) * k);
    }
  }
  return STOPS[STOPS.length - 1][1];
}

function roundedRectSdf(px, py, cx, cy, half, r) {
  const qx = Math.abs(px - cx) - half + r;
  const qy = Math.abs(py - cy) - half + r;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

/** 渲染 size×size 的 RGBA 像素（macOS Big Sur 图标网格：主体约占 80.5%，四周留阴影空间） */
function renderPixels(size) {
  const s = size / 1024;
  const cx = size / 2;
  const cy = size / 2;
  const half = 412 * s;
  const radius = 185 * s;
  const coreR = 190 * s;
  const shadowBlur = 40 * s;
  const shadowDy = 12 * s;
  const px = Buffer.alloc(size * size * 4);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const fx = x + 0.5;
      const fy = y + 0.5;
      const d = roundedRectSdf(fx, fy, cx, cy, half, radius);
      const cover = clamp01(0.5 - d);

      // 柔和投影
      const ds = roundedRectSdf(fx, fy - shadowDy, cx, cy, half, radius);
      const fall = 1 - clamp01((ds + shadowBlur * 0.25) / (shadowBlur * 1.25));
      const shadowA = 0.26 * fall * fall * (1 - cover);

      let r = 0;
      let g = 0;
      let b = 0;
      let a = shadowA;
      if (cover > 0) {
        const t = clamp01((fx - (cx - half) + (fy - (cy - half))) / (4 * half));
        let [cr, cg, cb] = gradient(t);
        // 顶部轻微高光
        const sheen = 0.12 * clamp01(1 - (fy - (cy - half)) / (half * 1.2));
        cr += (255 - cr) * sheen;
        cg += (255 - cg) * sheen;
        cb += (255 - cb) * sheen;
        // 中心暗色圆 + 内圈细光环
        const dc = Math.hypot(fx - cx, fy - cy) - coreR;
        const core = clamp01(0.5 - dc);
        const ring = 0.18 * clamp01(1 - Math.abs(dc + 6 * s) / (5 * s)) * core;
        cr = cr * (1 - core) + (CORE[0] + 255 * ring) * core;
        cg = cg * (1 - core) + (CORE[1] + 255 * ring) * core;
        cb = cb * (1 - core) + (CORE[2] + 255 * ring) * core;
        a = cover + shadowA * (1 - cover);
        const k = cover / a;
        r = cr * k;
        g = cg * k;
        b = cb * k;
      }
      const i = (y * size + x) * 4;
      px[i] = Math.round(r);
      px[i + 1] = Math.round(g);
      px[i + 2] = Math.round(b);
      px[i + 3] = Math.round(a * 255);
    }
  }
  return px;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

export function renderIconPng(size = 1024) {
  const px = renderPixels(size);
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 生成 AppIcon.icns；失败时返回 false（不影响其余构建） */
export function buildIcns(outIcns, workDir) {
  const iconset = path.join(workDir, 'AppIcon.iconset');
  fs.rmSync(iconset, { recursive: true, force: true });
  fs.mkdirSync(iconset, { recursive: true });
  const master = path.join(workDir, 'AppIcon-1024.png');
  fs.writeFileSync(master, renderIconPng(1024));
  try {
    for (const base of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const px = base * scale;
        const name = `icon_${base}x${base}${scale === 2 ? '@2x' : ''}.png`;
        const dst = path.join(iconset, name);
        if (px === 1024) fs.copyFileSync(master, dst);
        else execFileSync('/usr/bin/sips', ['-z', String(px), String(px), master, '--out', dst], { stdio: 'ignore' });
      }
    }
    execFileSync('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', outIcns], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(iconset, { recursive: true, force: true });
  }
}
