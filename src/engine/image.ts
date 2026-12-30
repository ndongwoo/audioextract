/**
 * Pure TypeScript image processing primitives (zero OpenCV / DOM dependency):
 * - RGBA buffer manipulation, cropping, scaling, grayscale, Otsu thresholding
 * - Linear-time horizontal/vertical morphological line opening
 * - Connected-component bounding box extraction
 * - Felzenszwalb & Huttenlocher exact O(W*H) 2D Euclidean distance transform
 * - Pure-JS rasterizer (thick lines, circles, rectangles) for symbol/line erasure
 * - Minimal uncompressed PNG encoder (for feeding clean preprocessed crops to Tesseract.js!)
 */

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray; // length = width * height * 4 (R, G, B, A)
}

export function cropRgba(
  img: RgbaImage,
  x: number,
  y: number,
  w: number,
  h: number,
): RgbaImage {
  const x0 = Math.max(0, Math.min(img.width, Math.round(x)));
  const y0 = Math.max(0, Math.min(img.height, Math.round(y)));
  const x1 = Math.max(x0, Math.min(img.width, Math.round(x + w)));
  const y1 = Math.max(y0, Math.min(img.height, Math.round(y + h)));
  const cw = x1 - x0;
  const ch = y1 - y0;
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let row = 0; row < ch; row++) {
    const srcOff = ((y0 + row) * img.width + x0) * 4;
    const dstOff = row * cw * 4;
    out.set(img.data.subarray(srcOff, srcOff + cw * 4), dstOff);
  }
  return { width: cw, height: ch, data: out };
}

export function toGrayLuma(img: RgbaImage): Uint8Array {
  const n = img.width * img.height;
  const out = new Uint8Array(n);
  const d = img.data;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    out[i] = Math.round(0.299 * d[o] + 0.587 * d[o + 1] + 0.114 * d[o + 2]);
  }
  return out;
}

export function toMinChannel(img: RgbaImage): Uint8Array {
  const n = img.width * img.height;
  const out = new Uint8Array(n);
  const d = img.data;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    out[i] = Math.min(d[o], d[o + 1], d[o + 2]);
  }
  return out;
}

export function medianU8(arr: Uint8Array, validMask?: Uint8Array): number {
  const hist = new Uint32Array(256);
  let total = 0;
  if (validMask) {
    for (let i = 0; i < arr.length; i++) {
      if (validMask[i]) {
        hist[arr[i]]++;
        total++;
      }
    }
  } else {
    for (let i = 0; i < arr.length; i++) {
      hist[arr[i]]++;
    }
    total = arr.length;
  }
  if (total === 0) return 250;
  const half = total >> 1;
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= half) return v;
  }
  return 250;
}

/** O(W*H) horizontal morphological opening with kernel (runLen, 1). */
export function morphOpenHorizontal(bin: Uint8Array, w: number, h: number, runLen: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    let run = 0;
    for (let x = 0; x <= w; x++) {
      if (x < w && bin[rowOff + x]) {
        run++;
      } else {
        if (run >= runLen) {
          out.fill(1, rowOff + x - run, rowOff + x);
        }
        run = 0;
      }
    }
  }
  return out;
}

/** O(W*H) vertical morphological opening with kernel (1, runLen). */
export function morphOpenVertical(bin: Uint8Array, w: number, h: number, runLen: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let run = 0;
    for (let y = 0; y <= h; y++) {
      if (y < h && bin[y * w + x]) {
        run++;
      } else {
        if (run >= runLen) {
          for (let yy = y - run; yy < y; yy++) {
            out[yy * w + x] = 1;
          }
        }
        run = 0;
      }
    }
  }
  return out;
}

/** Simple square dilation of radius r (separable O(W*H)). */
export function dilateSquare(bin: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return bin.slice();
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const ro = y * w;
    let last = -999999;
    for (let x = 0; x < w; x++) {
      if (bin[ro + x]) last = x;
      if (x - last <= r) tmp[ro + x] = 1;
    }
    last = 999999;
    for (let x = w - 1; x >= 0; x--) {
      if (bin[ro + x]) last = x;
      if (last - x <= r) tmp[ro + x] = 1;
    }
  }
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let last = -999999;
    for (let y = 0; y < h; y++) {
      if (tmp[y * w + x]) last = y;
      if (y - last <= r) out[y * w + x] = 1;
    }
    last = 999999;
    for (let y = h - 1; y >= 0; y--) {
      if (tmp[y * w + x]) last = y;
      if (last - y <= r) out[y * w + x] = 1;
    }
  }
  return out;
}

/** Connected components bounding boxes (8-connected via BFS). */
export function connectedComponentBboxes(
  bin: Uint8Array,
  w: number,
  h: number,
): Array<[number, number, number, number]> {
  const visited = new Uint8Array(w * h);
  const bboxes: Array<[number, number, number, number]> = [];
  const queue = new Int32Array(w * h);

  for (let i = 0; i < w * h; i++) {
    if (!bin[i] || visited[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;
    let minX = i % w;
    let maxX = minX;
    let minY = (i / w) | 0;
    let maxY = minY;

    while (head < tail) {
      const cur = queue[head++];
      const cx = cur % w;
      const cy = (cur / w) | 0;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      for (let dy = -1; dy <= 1; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= h) continue;
        const rowOff = ny * w;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          if (nx < 0 || nx >= w) continue;
          const ni = rowOff + nx;
          if (bin[ni] && !visited[ni]) {
            visited[ni] = 1;
            queue[tail++] = ni;
          }
        }
      }
    }
    bboxes.push([minX, minY, maxX - minX + 1, maxY - minY + 1]);
  }
  return bboxes;
}

/**
 * Exact O(W*H) 2D Euclidean Distance Transform (Felzenszwalb & Huttenlocher 2012).
 * Input: mask where 1 = foreground (distance 0), 0 = background.
 * Output: Float32Array of Euclidean distances to nearest foreground pixel.
 */
export function distanceTransform2D(fgMask: Uint8Array, w: number, h: number): Float32Array {
  const INF = 1e15;
  const maxDim = Math.max(w, h);
  const f = new Float64Array(maxDim);
  const d = new Float64Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float64Array(maxDim + 1);

  const dt1d = (n: number) => {
    let k = 0;
    v[0] = 0;
    z[0] = -INF;
    z[1] = INF;
    for (let q = 1; q < n; q++) {
      let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) {
        k--;
        s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < n; q++) {
      while (z[k + 1] < q) k++;
      const dx = q - v[k];
      d[q] = dx * dx + f[v[k]];
    }
  };

  const grid = new Float32Array(w * h);
  // 1. Transform along columns
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      f[y] = fgMask[y * w + x] ? 0.0 : INF;
    }
    dt1d(h);
    for (let y = 0; y < h; y++) {
      grid[y * w + x] = d[y];
    }
  }

  // 2. Transform along rows & take sqrt
  for (let y = 0; y < h; y++) {
    const ro = y * w;
    for (let x = 0; x < w; x++) {
      f[x] = grid[ro + x];
    }
    dt1d(w);
    for (let x = 0; x < w; x++) {
      grid[ro + x] = Math.sqrt(d[x]);
    }
  }

  return grid;
}

/** Rasterize a thick line segment onto a uint8 mask (for symbol/line erasure). */
export function drawThickLine(
  mask: Uint8Array,
  w: number,
  h: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  thickness: number,
): void {
  const rad = Math.max(1, Math.round(thickness / 2));
  const r2 = rad * rad;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
  for (let i = 0; i <= steps; i++) {
    const cx = Math.round(x1 + (dx * i) / steps);
    const cy = Math.round(y1 + (dy * i) / steps);
    const yMin = Math.max(0, cy - rad);
    const yMax = Math.min(h - 1, cy + rad);
    const xMin = Math.max(0, cx - rad);
    const xMax = Math.min(w - 1, cx + rad);
    for (let y = yMin; y <= yMax; y++) {
      const dy2 = (y - cy) * (y - cy);
      const ro = y * w;
      for (let x = xMin; x <= xMax; x++) {
        if ((x - cx) * (x - cx) + dy2 <= r2) {
          mask[ro + x] = 1;
        }
      }
    }
  }
}

/** Rasterize a thick circle outline onto a uint8 mask. */
export function drawThickCircle(
  mask: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  r: number,
  thickness: number,
): void {
  const halfT = Math.max(1, thickness / 2);
  const rIn = Math.max(0, r - halfT);
  const rOut = r + halfT;
  const rIn2 = rIn * rIn;
  const rOut2 = rOut * rOut;
  const yMin = Math.max(0, Math.floor(cy - rOut));
  const yMax = Math.min(h - 1, Math.ceil(cy + rOut));
  const xMin = Math.max(0, Math.floor(cx - rOut));
  const xMax = Math.min(w - 1, Math.ceil(cx + rOut));
  for (let y = yMin; y <= yMax; y++) {
    const dy2 = (y - cy) * (y - cy);
    const ro = y * w;
    for (let x = xMin; x <= xMax; x++) {
      const dist2 = (x - cx) * (x - cx) + dy2;
      if (dist2 >= rIn2 && dist2 <= rOut2) {
        mask[ro + x] = 1;
      }
    }
  }
}

/** Bilinear resize of grayscale Uint8Array. */
export function resizeGray(
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array {
  const dst = new Uint8Array(dw * dh);
  const scaleX = sw / dw;
  const scaleY = sh / dh;
  for (let y = 0; y < dh; y++) {
    const fy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(fy)));
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = Math.max(0, Math.min(1, fy - y0));
    for (let x = 0; x < dw; x++) {
      const fx = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(fx)));
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = Math.max(0, Math.min(1, fx - x0));
      const v00 = src[y0 * sw + x0];
      const v10 = src[y0 * sw + x1];
      const v01 = src[y1 * sw + x0];
      const v11 = src[y1 * sw + x1];
      const v = (v00 * (1 - wx) + v10 * wx) * (1 - wy) + (v01 * (1 - wx) + v11 * wx) * wy;
      dst[y * dw + x] = Math.round(v);
    }
  }
  return dst;
}

function catmullRomWeight(t: number): number {
  const x = Math.abs(t);
  if (x <= 1) return 1.5 * x * x * x - 2.5 * x * x + 1;
  if (x < 2) return -0.5 * x * x * x + 2.5 * x * x - 4 * x + 2;
  return 0;
}

/** Separable Catmull-Rom bicubic resize of RGBA image (preserves crisp edges when upscaling low-res captures). */
export function resizeRgbaBicubic(src: RgbaImage, dw: number, dh: number): RgbaImage {
  const sw = src.width;
  const sh = src.height;
  const out = new Uint8ClampedArray(dw * dh * 4);
  const scaleX = sw / dw;
  const scaleY = sh / dh;

  const tmp = new Float32Array(dw * sh * 4);
  for (let x = 0; x < dw; x++) {
    const fx = (x + 0.5) * scaleX - 0.5;
    const ix = Math.floor(fx);
    const tx = fx - ix;
    const x0 = Math.max(0, Math.min(sw - 1, ix - 1)) * 4;
    const x1 = Math.max(0, Math.min(sw - 1, ix)) * 4;
    const x2 = Math.max(0, Math.min(sw - 1, ix + 1)) * 4;
    const x3 = Math.max(0, Math.min(sw - 1, ix + 2)) * 4;
    const w0 = catmullRomWeight(tx + 1);
    const w1 = catmullRomWeight(tx);
    const w2 = catmullRomWeight(tx - 1);
    const w3 = catmullRomWeight(tx - 2);
    for (let y = 0; y < sh; y++) {
      const rowOff = y * sw * 4;
      const dstOff = (y * dw + x) * 4;
      for (let c = 0; c < 4; c++) {
        tmp[dstOff + c] =
          src.data[rowOff + x0 + c] * w0 +
          src.data[rowOff + x1 + c] * w1 +
          src.data[rowOff + x2 + c] * w2 +
          src.data[rowOff + x3 + c] * w3;
      }
    }
  }

  for (let y = 0; y < dh; y++) {
    const fy = (y + 0.5) * scaleY - 0.5;
    const iy = Math.floor(fy);
    const ty = fy - iy;
    const y0 = Math.max(0, Math.min(sh - 1, iy - 1)) * dw * 4;
    const y1 = Math.max(0, Math.min(sh - 1, iy)) * dw * 4;
    const y2 = Math.max(0, Math.min(sh - 1, iy + 1)) * dw * 4;
    const y3 = Math.max(0, Math.min(sh - 1, iy + 2)) * dw * 4;
    const w0 = catmullRomWeight(ty + 1);
    const w1 = catmullRomWeight(ty);
    const w2 = catmullRomWeight(ty - 1);
    const w3 = catmullRomWeight(ty - 2);
    const dstRow = y * dw * 4;
    for (let x = 0; x < dw; x++) {
      const xo = x * 4;
      const dstOff = dstRow + xo;
      for (let c = 0; c < 4; c++) {
        const v =
          tmp[y0 + xo + c] * w0 +
          tmp[y1 + xo + c] * w1 +
          tmp[y2 + xo + c] * w2 +
          tmp[y3 + xo + c] * w3;
        out[dstOff + c] = Math.max(0, Math.min(255, Math.round(v)));
      }
    }
  }

  return { width: dw, height: dh, data: out };
}

/** 3x3 Gaussian blur on grayscale Uint8Array. */
export function blur3x3Gray(src: Uint8Array, w: number, h: number): Uint8Array {
  const dst = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - 1);
    const y2 = Math.min(h - 1, y + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - 1);
      const x2 = Math.min(w - 1, x + 1);
      const s =
        src[y0 * w + x0] +
        2 * src[y0 * w + x] +
        src[y0 * w + x2] +
        2 * src[y * w + x0] +
        4 * src[y * w + x] +
        2 * src[y * w + x2] +
        src[y2 * w + x0] +
        2 * src[y2 * w + x] +
        src[y2 * w + x2];
      dst[y * w + x] = (s + 8) >> 4;
    }
  }
  return dst;
}

/** Otsu binary threshold on grayscale Uint8Array (0 or 255). */
export function otsuThreshold(gray: Uint8Array): Uint8Array {
  const hist = new Uint32Array(256);
  let minV = 255;
  let maxV = 0;
  for (let i = 0; i < gray.length; i++) {
    const v = gray[i];
    hist[v]++;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const out = new Uint8Array(gray.length);
  if (maxV - minV < 20) {
    out.fill(255);
    return out;
  }

  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];

  let sumB = 0;
  let wB = 0;
  const total = gray.length;
  let maxVar = -1;
  let thr = 128;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      thr = t;
    }
  }

  for (let i = 0; i < gray.length; i++) {
    out[i] = gray[i] > thr ? 255 : 0;
  }
  return out;
}

/** Pad a grayscale image with constant white border (255). */
export function padGray(
  gray: Uint8Array,
  w: number,
  h: number,
  pad: number,
  val: number = 255,
): { data: Uint8Array; width: number; height: number } {
  const nw = w + pad * 2;
  const nh = h + pad * 2;
  const out = new Uint8Array(nw * nh);
  out.fill(val);
  for (let y = 0; y < h; y++) {
    out.set(gray.subarray(y * w, (y + 1) * w), (y + pad) * nw + pad);
  }
  return { data: out, width: nw, height: nh };
}

/**
 * Pure-JS valid PNG encoder (uncompressed zlib stored blocks, grayscale 8-bit)
 * so preprocessed OCR crops work identically in Web Worker AND Node/Vitest!
 */
const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < bytes.length; i++) {
    s1 = (s1 + bytes[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  dv.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)), false);
  return chunk;
}

export function encodeGrayPng(gray: Uint8Array, width: number, height: number): Uint8Array {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // color type 0 = grayscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // Raw scanlines (1 filter byte 0x00 per row + width bytes)
  const rawLen = height * (width + 1);
  const raw = new Uint8Array(rawLen);
  for (let y = 0; y < height; y++) {
    const dst = y * (width + 1);
    raw[dst] = 0;
    raw.set(gray.subarray(y * width, (y + 1) * width), dst + 1);
  }

  // Wrap raw in uncompressed zlib blocks (max 65535 bytes per block)
  const maxBlock = 65535;
  const numBlocks = Math.max(1, Math.ceil(rawLen / maxBlock));
  const zlibBuf = new Uint8Array(2 + rawLen + numBlocks * 5 + 4);
  zlibBuf[0] = 0x78;
  zlibBuf[1] = 0x01;
  let pos = 2;
  for (let off = 0; off < rawLen || (rawLen === 0 && off === 0); off += maxBlock) {
    const len = Math.min(maxBlock, rawLen - off);
    const isLast = off + len >= rawLen ? 1 : 0;
    zlibBuf[pos++] = isLast;
    zlibBuf[pos++] = len & 0xff;
    zlibBuf[pos++] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    zlibBuf[pos++] = nlen & 0xff;
    zlibBuf[pos++] = (nlen >>> 8) & 0xff;
    if (len > 0) {
      zlibBuf.set(raw.subarray(off, off + len), pos);
      pos += len;
    }
    if (rawLen === 0) break;
  }
  const adler = adler32(raw);
  const zv = new DataView(zlibBuf.buffer);
  zv.setUint32(pos, adler, false);

  const cIhdr = makeChunk('IHDR', ihdr);
  const cIdat = makeChunk('IDAT', zlibBuf);
  const cIend = makeChunk('IEND', new Uint8Array(0));

  const png = new Uint8Array(sig.length + cIhdr.length + cIdat.length + cIend.length);
  let p = 0;
  png.set(sig, p); p += sig.length;
  png.set(cIhdr, p); p += cIhdr.length;
  png.set(cIdat, p); p += cIdat.length;
  png.set(cIend, p);
  return png;
}
