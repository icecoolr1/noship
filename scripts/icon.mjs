// No-Ship 应用图标：纸色圆角方块 + 单色墨迹帆船。
// 帆被一道 45° 细缝切断，船身与帆之间留一道横缝，暗示「无舰」。
// 纯 Node 绘制 PNG（SDF 抗锯齿），再用 macOS 自带 sips / iconutil 生成 .icns，无第三方依赖；
// Windows 的 .ico 同样在这里按多档尺寸生成（32 位 BGRA DIB），供 WinForms 窗口与托盘图标使用。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const PAPER = [0xf5, 0xf0, 0xe7];
const PAPER_EDGE = [0xe7, 0xdf, 0xcf];
const INK = [0x22, 0x20, 0x1d];

// 以下几何都定义在 1024 的坐标系里，渲染时再按尺寸缩放
const SAIL = [[540, 244], [540, 548], [300, 548]];
const SLASH_C = 26;
const SLASH_HALF = 21;
const HULL = { top: 592, depth: 94, halfTop: 230, halfBottom: 202, belly: 40 };

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function roundedRectSdf(px, py, cx, cy, half, r) {
  const qx = Math.abs(px - cx) - half + r;
  const qy = Math.abs(py - cy) - half + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** 多边形有符号距离：内部为负，外部为正（用于抗锯齿边缘） */
function polyDist(px, py, pts) {
  let d = Infinity;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    const ex = xj - xi;
    const ey = yj - yi;
    const t = Math.max(0, Math.min(1, ((px - xi) * ex + (py - yi) * ey) / (ex * ex + ey * ey)));
    d = Math.min(d, Math.hypot(xi + t * ex - px, yi + t * ey - py));
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside ? -d : d;
}

/** 船身闭合轮廓：水平上缘 → 两侧微内收 → 椭圆底 */
function hullPath({ top, depth, halfTop, halfBottom, belly }) {
  const cx = 512;
  const cy = top + depth - belly;
  const pts = [
    [cx - halfTop, top],
    [cx + halfTop, top],
    [cx + halfBottom, cy],
  ];
  const steps = 24;
  for (let i = 1; i < steps; i++) {
    const a = (i / steps) * Math.PI;
    pts.push([cx + halfBottom * Math.cos(a), cy + belly * Math.sin(a)]);
  }
  pts.push([cx - halfBottom, cy]);
  return pts;
}

/** 45° 斜缝：沿 (x - y) 方向的带状空洞，half 为垂直半宽 */
const slash = (x, y) => Math.abs(x - 512 - (y - 512) - SLASH_C) / Math.SQRT2 - SLASH_HALF;

const HULL_PTS = hullPath(HULL);

// 图形在纸色方块里放大并居中：原先只占方块宽度的约 56%，Dock 尺寸下显得太小
const GLYPH_SCALE = 1.34;
const GLYPH_CENTER_Y = 468;

/** 图形整体的有符号距离：帆与船身的并集，再挖掉斜缝（先按 GLYPH_SCALE 放大居中） */
function glyph(ox, oy) {
  const x = (ox - 512) / GLYPH_SCALE + 512;
  const y = (oy - 512) / GLYPH_SCALE + GLYPH_CENTER_Y;
  return glyphRaw(x, y) * GLYPH_SCALE;
}

function glyphRaw(x, y) {
  const sail = Math.max(polyDist(x, y, SAIL), -slash(x, y));
  return Math.min(sail, polyDist(x, y, HULL_PTS));
}

// 墨迹本身（未经 GLYPH_SCALE/GLYPH_CENTER_Y 居中）的包围盒：帆+船身的几何坐标范围
const GLYPH_BBOX = { x0: 282, x1: 742, y0: 244, y1: 686 };
const GLYPH_BCX = (GLYPH_BBOX.x0 + GLYPH_BBOX.x1) / 2;
const GLYPH_BCY = (GLYPH_BBOX.y0 + GLYPH_BBOX.y1) / 2;
const GLYPH_BSPAN = Math.max(GLYPH_BBOX.x1 - GLYPH_BBOX.x0, GLYPH_BBOX.y1 - GLYPH_BBOX.y0);

/**
 * 渲染菜单栏托盘用的 template image：只画墨迹（纯黑 + alpha），不画纸色底和圆角方块，
 * 系统会按菜单栏明暗自动着色（NSImage.template = YES）。帆船按自身包围盒居中、按 fill 比例填满画布。
 */
function renderTrayPixels(size, fill = 0.86) {
  const scale = (size * fill) / GLYPH_BSPAN;
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const fx = x + 0.5;
      const fy = y + 0.5;
      const gx = (fx - size / 2) / scale + GLYPH_BCX;
      const gy = (fy - size / 2) / scale + GLYPH_BCY;
      const a = clamp01(0.5 - glyphRaw(gx, gy) * scale);
      const i = (y * size + x) * 4;
      px[i + 3] = Math.round(a * 255);
    }
  }
  return px;
}

/** 渲染 size×size 的 RGBA 像素（macOS Big Sur 图标网格：主体约占 80.5%，四周留阴影空间） */
function renderPixels(size) {
  const s = size / 1024;
  const cx = size / 2;
  const cy = size / 2;
  const half = 412 * s;
  const radius = 185 * s;
  const px = Buffer.alloc(size * size * 4);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const fx = x + 0.5;
      const fy = y + 0.5;
      const cover = clamp01(0.5 - roundedRectSdf(fx, fy, cx, cy, half, radius));

      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      const over = (cr, cg, cb, ca) => {
        r = cr * ca + r * (1 - ca);
        g = cg * ca + g * (1 - ca);
        b = cb * ca + b * (1 - ca);
        a = ca + a * (1 - ca);
      };

      if (cover > 0) {
        const gx = fx / s;
        const gy = fy / s;
        // 纸色底：极轻的对角明暗过渡，避免死板
        const tilt = clamp01((gx + gy) / 2048);
        const paper = PAPER.map((c, i) => c + (PAPER_EDGE[i] - c) * tilt * 0.42);
        over(paper[0], paper[1], paper[2], cover);
        const ink = clamp01(0.5 - glyph(gx, gy) * s) * cover;
        if (ink > 0) over(INK[0], INK[1], INK[2], ink);
      }

      const i = (y * size + x) * 4;
      if (a > 0) {
        px[i] = Math.round(r / a);
        px[i + 1] = Math.round(g / a);
        px[i + 2] = Math.round(b / a);
      }
      px[i + 3] = Math.round(clamp01(a) * 255);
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

/** 把 RGBA 像素编码成 PNG（8-bit，带 alpha） */
function encodeRgbaPng(size, px) {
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

export function renderIconPng(size = 1024) {
  return encodeRgbaPng(size, renderPixels(size));
}

/** 渲染菜单栏托盘图标 PNG：纯黑墨迹 + alpha，交给 NSImage 当 template image 用 */
export function renderTrayPng(size, fill = 0.86) {
  return encodeRgbaPng(size, renderTrayPixels(size, fill));
}

/** 单档尺寸的 ICO 位图：BITMAPINFOHEADER + 自下而上的 32 位 BGRA 像素 + 全 0 的 AND 掩码 */
function encodeIcoDib(size, px) {
  const header = Buffer.alloc(40);
  const xorSize = size * size * 4;
  const maskStride = Math.floor((size + 31) / 32) * 4;
  const maskSize = maskStride * size;
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // XOR 位图 + AND 掩码，高度是两倍
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16); // BI_RGB
  header.writeUInt32LE(xorSize + maskSize, 20);
  const xor = Buffer.alloc(xorSize);
  for (let y = 0; y < size; y++) {
    const srcRow = (size - 1 - y) * size * 4;
    const dstRow = y * size * 4;
    for (let x = 0; x < size; x++) {
      const s = srcRow + x * 4;
      const d = dstRow + x * 4;
      xor[d] = px[s + 2];
      xor[d + 1] = px[s + 1];
      xor[d + 2] = px[s];
      xor[d + 3] = px[s + 3];
    }
  }
  return Buffer.concat([header, xor, Buffer.alloc(maskSize)]);
}

/** 生成 .ico：每档尺寸一个 32 位 DIB 帧，.NET Framework 的 Icon / NotifyIcon 与资源管理器都能直接读取 */
export function renderIco(sizes = [16, 24, 32, 48, 64, 128, 256]) {
  const images = sizes.map((size) => encodeIcoDib(size, renderPixels(size)));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + images.length * 16;
  for (let i = 0; i < images.length; i++) {
    const size = sizes[i];
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size; // 0 表示 256
    entry[1] = size >= 256 ? 0 : size;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(images[i].length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += images[i].length;
  }
  return Buffer.concat([header, ...entries, ...images]);
}

/** 写出 Windows 应用图标 app.ico */
export function buildIco(outIco) {
  fs.writeFileSync(outIco, renderIco());
}

/** 生成菜单栏托盘用的 TrayIcon.png / @2x / @3x（18pt 规格），写入 resourcesDir */
export function buildTrayIcons(resourcesDir) {
  for (const scale of [1, 2, 3]) {
    const size = 18 * scale;
    const name = `TrayIcon${scale === 1 ? '' : `@${scale}x`}.png`;
    fs.writeFileSync(path.join(resourcesDir, name), renderTrayPng(size));
  }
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
