/**
 * 玄圭 AI（xgai）Q 版动态机器人 GIF 头像生成器（零外部依赖，纯 TypeScript GIF89a + LZW 编码，v0.8.112）：
 * 1. 生成 8 套 64×64、10 帧无限循环的 Q 版动态机器人 `.gif` 精灵图，落盘至 `web/public/avatars/`；
 * 2. 涵盖严肃指挥官、魅力萌系、铁血将军、科普学者、暖心助手、赛博极客、友邻伙伴与群聊协作 8 种人设风格；
 * 3. 每张图片具备悬浮微动、眨眼表情、天线/装饰呼吸光与专属徽记，体积小（<12 KB）、前端零运行时开销。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 画布边长（像素）。 */
const SIZE = 64;
/** 单张动态 GIF 帧数。 */
const FRAME_COUNT = 10;
/** 每帧显示时长（单位 10ms，14 = 140ms ≈ 7fps 流畅 Q 弹循环）。 */
const FRAME_DELAY_CS = 14;

/** 机器人人设视觉配置。 */
interface BotSpriteSpec {
  readonly fileName: string;          /** 输出文件名 */
  readonly style: string;             /** 专属配饰与表情风格标识 */
  readonly palette: readonly number[]; /** 16 色 RGB 调色板（索引 0 为背景深色，15 为高光白） */
}

/** 8 套 Q 版机器人调色板与风格定义。 */
const SPRITE_SPECS: readonly BotSpriteSpec[] = [
  {
    fileName: 'qbot-commander.gif',
    style: 'commander',
    palette: [
      0x101828, 0x172554, 0x1e3a8a, 0x2563eb, 0x3b82f6, 0x93c5fd, 0xdbeafe, 0x0f172a,
      0x38bdf8, 0xf59e0b, 0xfcd34d, 0x1e293b, 0x64748b, 0xe2e8f0, 0x60a5fa, 0xffffff,
    ],
  },
  {
    fileName: 'qbot-glam.gif',
    style: 'glam',
    palette: [
      0x201028, 0x4a1d54, 0x86198f, 0xc026d3, 0xec4899, 0xf9a8d4, 0xfce7f3, 0x1f122b,
      0xf472b6, 0xfb7185, 0xfde047, 0x3b1d45, 0xa855f7, 0xf5d0fe, 0xf43f5e, 0xffffff,
    ],
  },
  {
    fileName: 'qbot-general.gif',
    style: 'general',
    palette: [
      0x221012, 0x450a0a, 0x991b1b, 0xdc2626, 0xef4444, 0xfca5a5, 0xfee2e2, 0x1c1917,
      0xf97316, 0xf59e0b, 0xfef08a, 0x3f2323, 0x78716c, 0xe7e5e4, 0xfb923c, 0xffffff,
    ],
  },
  {
    fileName: 'qbot-scholar.gif',
    style: 'scholar',
    palette: [
      0x0b1f22, 0x134e4a, 0x0f766e, 0x0d9488, 0x14b8a6, 0x5eead4, 0xccfbf1, 0x0f172a,
      0x22d3ee, 0xfacc15, 0xfef08a, 0x1e3a3a, 0x64748b, 0xe2e8f0, 0x34d399, 0xffffff,
    ],
  },
  {
    fileName: 'qbot-helper.gif',
    style: 'helper',
    palette: [
      0x0e1a2b, 0x0c4a6e, 0x0369a1, 0x0284c7, 0x38bdf8, 0xbae6fd, 0xe0f2fe, 0x172554,
      0x34d399, 0xfbbf24, 0xfef08a, 0x1e3a5f, 0x7dd3fc, 0xf1f5f9, 0xf472b6, 0xffffff,
    ],
  },
  {
    fileName: 'qbot-geek.gif',
    style: 'geek',
    palette: [
      0x141026, 0x2e1065, 0x5b21b6, 0x7c3aed, 0x8b5cf6, 0xc4b5fd, 0xede9fe, 0x0f172a,
      0x22d3ee, 0x4ade80, 0xa3e635, 0x272042, 0x6366f1, 0xe2e8f0, 0x38bdf8, 0xffffff,
    ],
  },
  {
    fileName: 'qbot-friend.gif',
    style: 'friend',
    palette: [
      0x24160b, 0x7c2d12, 0xc2410c, 0xea580c, 0xf97316, 0xfdba74, 0xffedd5, 0x1c1917,
      0xfacc15, 0x38bdf8, 0xfef08a, 0x431407, 0x9a3412, 0xfef3c7, 0xfb7185, 0xffffff,
    ],
  },
  {
    fileName: 'qbot-group.gif',
    style: 'group',
    palette: [
      0x0a1f16, 0x064e3b, 0x047857, 0x059669, 0x10b981, 0x6ee7b7, 0xd1fae5, 0x0f172a,
      0x38bdf8, 0xfbbf24, 0xfef08a, 0x14532d, 0x34d399, 0xecfdf5, 0x22d3ee, 0xffffff,
    ],
  },
];

//==========================================================
// 一、基础 2D 像素绘图原语
//==========================================================

/** 在帧缓冲中安全绘制单个像素点。 */
function setPx(buf: Uint8Array, x: number, y: number, colorIdx: number): void {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || ix >= SIZE || iy < 0 || iy >= SIZE) return;
  buf[iy * SIZE + ix] = colorIdx;
}

/** 绘制填充圆角矩形。 */
function fillRoundRect(
  buf: Uint8Array,
  x0: number,
  y0: number,
  w: number,
  h: number,
  radius: number,
  colorIdx: number,
): void {
  const r = Math.min(radius, Math.floor(w / 2), Math.floor(h / 2));
  for (let dy = 0; dy < h; dy += 1) {
    for (let dx = 0; dx < w; dx += 1) {
      let cx = 0;
      let cy = 0;
      if (dx < r && dy < r) { cx = r - dx; cy = r - dy; }
      else if (dx >= w - r && dy < r) { cx = dx - (w - r - 1); cy = r - dy; }
      else if (dx < r && dy >= h - r) { cx = r - dx; cy = dy - (h - r - 1); }
      else if (dx >= w - r && dy >= h - r) { cx = dx - (w - r - 1); cy = dy - (h - r - 1); }
      if (cx * cx + cy * cy <= r * r + 1) setPx(buf, x0 + dx, y0 + dy, colorIdx);
    }
  }
}

/** 绘制填充圆。 */
function fillCircle(buf: Uint8Array, cx: number, cy: number, r: number, colorIdx: number): void {
  const r2 = r * r;
  for (let dy = -r; dy <= r; dy += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      if (dx * dx + dy * dy <= r2) setPx(buf, cx + dx, cy + dy, colorIdx);
    }
  }
}

/** 绘制菱形闪光星点。 */
function drawSparkle(buf: Uint8Array, cx: number, cy: number, arm: number, colorIdx: number): void {
  setPx(buf, cx, cy, colorIdx);
  for (let d = 1; d <= arm; d += 1) {
    setPx(buf, cx - d, cy, colorIdx);
    setPx(buf, cx + d, cy, colorIdx);
    setPx(buf, cx, cy - d, colorIdx);
    setPx(buf, cx, cy + d, colorIdx);
  }
}

//==========================================================
// 二、Q 版动态机器人逐帧渲染器
//==========================================================

/** 渲染背景柔和光晕与风格专属顶部配饰（星徽、蝴蝶结、角盔、眼镜、耳机等）。 */
function drawAccessory(buf: Uint8Array, style: string, bobY: number, frame: number): void {
  const pulse = frame % 2 === 0 ? 10 : 9;
  if (style === 'commander') {
    fillRoundRect(buf, 16, 13 + bobY, 32, 6, 3, 2);
    fillRoundRect(buf, 13, 17 + bobY, 38, 3, 1, 9);
    drawSparkle(buf, 32, 15 + bobY, 2, pulse);
    return;
  }
  if (style === 'glam') {
    fillCircle(buf, 22, 15 + bobY, 5, 4);
    fillCircle(buf, 42, 15 + bobY, 5, 4);
    fillCircle(buf, 32, 16 + bobY, 3, 10);
    const heartY = 10 - (frame % 4);
    drawSparkle(buf, 52, heartY + 2, 2, 14);
    return;
  }
  if (style === 'general') {
    for (let i = 0; i < 7; i += 1) {
      fillRoundRect(buf, 17 - i, 18 - i + bobY, 4, 3, 1, 10);
      fillRoundRect(buf, 43 + i, 18 - i + bobY, 4, 3, 1, 10);
    }
    fillRoundRect(buf, 28, 12 + bobY, 8, 5, 2, 9);
    return;
  }
  if (style === 'scholar') {
    fillRoundRect(buf, 22, 11 + bobY, 20, 3, 1, 10);
    drawSparkle(buf, 52, 14 + (frame % 3), 2, 8);
    return;
  }
  if (style === 'geek') {
    fillRoundRect(buf, 8, 25 + bobY, 6, 16, 3, 8);
    fillRoundRect(buf, 50, 25 + bobY, 6, 16, 3, 8);
    fillRoundRect(buf, 12, 14 + bobY, 40, 4, 2, 3);
    drawSparkle(buf, 11, 20 + (frame % 3), 1, 9);
    return;
  }
  if (style === 'group') {
    const waveR = 4 + (frame % 3) * 2;
    drawSparkle(buf, 32, 9 + bobY, waveR > 6 ? 2 : 1, 8);
    fillCircle(buf, 22, 12 + bobY, 2, 9);
    fillCircle(buf, 42, 12 + bobY, 2, 9);
    return;
  }
  fillRoundRect(buf, 31, 10 + bobY, 2, 8, 1, 5);
  fillCircle(buf, 32, 9 + bobY, 3, pulse);
}

/** 渲染面部屏幕内的眨眼、表情与风格专属眼睛效果。 */
function drawFaceFeatures(buf: Uint8Array, style: string, bobY: number, frame: number): void {
  const isBlink = frame === 4 || frame === 8;
  const eyeY = 30 + bobY;
  const mouthY = 39 + bobY;

  if (style === 'commander') {
    fillRoundRect(buf, 18, eyeY - 2, 28, 6, 2, 8);
    const scanX = 20 + ((frame * 3) % 22);
    fillRoundRect(buf, scanX, eyeY - 1, 4, 4, 1, 15);
    fillRoundRect(buf, 27, mouthY, 10, 2, 1, 5);
    return;
  }
  if (isBlink) {
    fillRoundRect(buf, 20, eyeY + 1, 7, 2, 1, 8);
    fillRoundRect(buf, 37, eyeY + 1, 7, 2, 1, 8);
  } else {
    fillCircle(buf, 23, eyeY + 1, 4, 8);
    fillCircle(buf, 40, eyeY + 1, 4, 8);
    fillCircle(buf, 24, eyeY, 1, 15);
    fillCircle(buf, 41, eyeY, 1, 15);
  }
  if (style === 'scholar') {
    fillRoundRect(buf, 18, eyeY - 3, 11, 2, 1, 10);
    fillRoundRect(buf, 35, eyeY - 3, 11, 2, 1, 10);
    fillRoundRect(buf, 29, eyeY - 1, 6, 2, 1, 10);
  }
  if (style === 'glam' || style === 'helper' || style === 'friend') {
    fillCircle(buf, 18, eyeY + 6, 2, 14);
    fillCircle(buf, 46, eyeY + 6, 2, 14);
  }
  if (style === 'general') {
    fillRoundRect(buf, 19, eyeY - 4, 9, 2, 1, 9);
    fillRoundRect(buf, 36, eyeY - 4, 9, 2, 1, 9);
    fillRoundRect(buf, 28, mouthY, 8, 2, 1, 10);
  } else {
    fillRoundRect(buf, 27, mouthY, 10, 2, 1, 15);
    setPx(buf, 26, mouthY - 1, 15);
    setPx(buf, 37, mouthY - 1, 15);
  }
}

/** 渲染单个机器人指定帧的 64×64 索引像素数组。 */
function renderFrame(spec: BotSpriteSpec, frame: number): Uint8Array {
  const buf = new Uint8Array(SIZE * SIZE);
  const bobTable = [0, 0, -1, -2, -2, -1, 0, 1, 1, 0];
  const bobY = bobTable[frame % bobTable.length] ?? 0;

  // 1. 柔和圆角背景底板与角落星点
  fillRoundRect(buf, 2, 2, 60, 60, 14, 1);
  fillCircle(buf, 32, 34, 24, 11);
  if (frame % 3 === 0) drawSparkle(buf, 12, 12, 1, 6);
  if (frame % 3 === 1) drawSparkle(buf, 52, 50, 1, 6);

  // 2. Q 版身体与小手臂（随呼吸上下微动）
  fillRoundRect(buf, 20, 46 + bobY, 24, 13, 6, 3);
  fillRoundRect(buf, 25, 49 + bobY, 14, 7, 3, 5);
  fillCircle(buf, 32, 52 + bobY, 2, frame % 2 === 0 ? 10 : 8);
  const armLift = frame === 2 || frame === 3 ? -2 : 0;
  fillRoundRect(buf, 12, 47 + bobY + armLift, 7, 9, 3, 4);
  fillRoundRect(buf, 45, 47 + bobY, 7, 9, 3, 4);

  // 3. 大圆脑袋、高光边、耳麦与面部显示窗
  fillRoundRect(buf, 10, 28 + bobY, 5, 11, 2, 4);
  fillRoundRect(buf, 49, 28 + bobY, 5, 11, 2, 4);
  fillRoundRect(buf, 13, 17 + bobY, 38, 30, 11, 4);
  fillRoundRect(buf, 16, 19 + bobY, 32, 4, 2, 5);
  fillRoundRect(buf, 16, 22 + bobY, 32, 22, 8, 7);

  // 4. 叠加人设专属配饰与面部灵动五官
  drawAccessory(buf, spec.style, bobY, frame);
  drawFaceFeatures(buf, spec.style, bobY, frame);
  return buf;
}

//==========================================================
// 三、零依赖 GIF89a + LZW 编码器
//==========================================================

/** 对 4-bit 索引像素流执行标准 GIF LZW 压缩，输出子块字节数组。 */
function encodeLzwSubBlocks(indices: Uint8Array, minCodeSize: number): number[] {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let dict = new Map<string, number>();

  const packedBytes: number[] = [];
  let bitBuf = 0;
  let bitCount = 0;

  const emitCode = (code: number): void => {
    bitBuf |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      packedBytes.push(bitBuf & 0xff);
      bitBuf >>= 8;
      bitCount -= 8;
    }
  };

  emitCode(clearCode);
  let prefix = String(indices[0] ?? 0);
  for (let i = 1; i < indices.length; i += 1) {
    const px = indices[i] ?? 0;
    const combined = `${prefix},${String(px)}`;
    const existing = dict.get(combined);
    if (existing !== undefined) {
      prefix = String(existing);
      continue;
    }
    emitCode(Number(prefix));
    if (nextCode < 4096) {
      dict.set(combined, nextCode);
      nextCode += 1;
      if (nextCode > (1 << codeSize) && codeSize < 12) codeSize += 1;
    } else {
      emitCode(clearCode);
      dict = new Map<string, number>();
      codeSize = minCodeSize + 1;
      nextCode = eoiCode + 1;
    }
    prefix = String(px);
  }
  emitCode(Number(prefix));
  emitCode(eoiCode);
  if (bitCount > 0) packedBytes.push(bitBuf & 0xff);

  const subBlocks: number[] = [minCodeSize];
  for (let pos = 0; pos < packedBytes.length; pos += 255) {
    const end = Math.min(pos + 255, packedBytes.length);
    subBlocks.push(end - pos);
    for (let k = pos; k < end; k += 1) subBlocks.push(packedBytes[k] ?? 0);
  }
  subBlocks.push(0);
  return subBlocks;
}

/** 将多帧 64×64 像素与 16 色调色板编码为循环播放的 GIF89a 二进制缓冲区。 */
function encodeAnimatedGif(frames: readonly Uint8Array[], palette: readonly number[]): Buffer {
  const bytes: number[] = [];
  const pushStr = (s: string): void => {
    for (let i = 0; i < s.length; i += 1) bytes.push(s.charCodeAt(i) & 0xff);
  };
  const pushU16 = (v: number): void => {
    bytes.push(v & 0xff, (v >> 8) & 0xff);
  };

  // Header + Logical Screen Descriptor (16 colors => packed 0x83: GCT flag=1, size=3 -> 2^(3+1)=16)
  pushStr('GIF89a');
  pushU16(SIZE);
  pushU16(SIZE);
  bytes.push(0xb3, 0x00, 0x00);

  // Global Color Table (16 * 3 bytes)
  for (let i = 0; i < 16; i += 1) {
    const rgb = palette[i] ?? 0;
    bytes.push((rgb >> 16) & 0xff, (rgb >> 8) & 0xff, rgb & 0xff);
  }

  // NETSCAPE2.0 Infinite Loop Application Extension
  bytes.push(0x21, 0xff, 0x0b);
  pushStr('NETSCAPE2.0');
  bytes.push(0x03, 0x01, 0x00, 0x00, 0x00);

  // Per-frame Graphic Control Extension + Image Descriptor + LZW Data
  for (const frame of frames) {
    bytes.push(0x21, 0xf9, 0x04, 0x04);
    pushU16(FRAME_DELAY_CS);
    bytes.push(0x00, 0x00);
    bytes.push(0x2c);
    pushU16(0);
    pushU16(0);
    pushU16(SIZE);
    pushU16(SIZE);
    bytes.push(0x00);
    const lzw = encodeLzwSubBlocks(frame, 4);
    for (const b of lzw) bytes.push(b);
  }

  bytes.push(0x3b);
  return Buffer.from(bytes);
}

/** 批量生成全部 8 个 Q 版动态机器人 GIF 头像并落盘至 `web/public/avatars/`。 */
function main(): void {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const outDir = path.join(repoRoot, 'web', 'public', 'avatars');
  fs.mkdirSync(outDir, { recursive: true });

  for (const spec of SPRITE_SPECS) {
    const frames: Uint8Array[] = [];
    for (let f = 0; f < FRAME_COUNT; f += 1) frames.push(renderFrame(spec, f));
    const gifBuf = encodeAnimatedGif(frames, spec.palette);
    const dest = path.join(outDir, spec.fileName);
    fs.writeFileSync(dest, gifBuf);
    console.log(`[avatar] ${spec.fileName}  ${(gifBuf.length / 1024).toFixed(1)} KiB`);
  }
}

main();
