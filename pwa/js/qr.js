/**
 * Self-contained ISO/IEC 18004 QR Code encoder (Byte mode, ECC-L, Versions 1..6, up to 134 bytes).
 */

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x = (x << 1) ^ (x & 128 ? 0x11d : 0);
}

const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function rsGenerator(deg) {
  let poly = [1];
  for (let i = 0; i < deg; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= mul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, deg) {
  const gen = rsGenerator(deg);
  const rem = new Uint8Array(deg);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[deg - 1] = 0;
    for (let i = 0; i < deg; i++) rem[i] ^= mul(gen[i + 1], factor);
  }
  return rem;
}

// [version, dataCodewords, eccPerBlock, numBlocks, alignmentCenters] for ECC-L
const VERSIONS = [
  null,
  [1, 19, 7, 1, []],
  [2, 34, 10, 1, [6, 18]],
  [3, 55, 15, 1, [6, 22]],
  [4, 80, 20, 1, [6, 26]],
  [5, 108, 26, 1, [6, 30]],
  [6, 136, 18, 2, [6, 34]],
];

export function encodeQr(text) {
  const bytes = new TextEncoder().encode(text);
  const v = VERSIONS.slice(1).find((x) => bytes.length + 2 <= x[1]);
  if (!v) throw new Error('URL too long for QR (max 134 bytes)');
  const [ver, dataCap, eccLen, blocks, align] = v;
  const size = ver * 4 + 17;

  const bits = [];
  const push = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  push(0x4, 4);
  push(bytes.length, 8);
  for (const b of bytes) push(b, 8);
  push(0, Math.min(4, dataCap * 8 - bits.length));
  while (bits.length % 8) bits.push(0);

  const cw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    cw.push(b);
  }
  for (let p = 0; cw.length < dataCap; p ^= 1) cw.push(p ? 0x11 : 0xec);

  const blkSize = dataCap / blocks;
  const dBlks = [];
  const eBlks = [];
  for (let i = 0; i < blocks; i++) {
    const sl = cw.slice(i * blkSize, (i + 1) * blkSize);
    dBlks.push(sl);
    eBlks.push(rsRemainder(sl, eccLen));
  }
  const all = [];
  for (let i = 0; i < blkSize; i++) for (let b = 0; b < blocks; b++) all.push(dBlks[b][i]);
  for (let i = 0; i < eccLen; i++) for (let b = 0; b < blocks; b++) all.push(eBlks[b][i]);

  const mod = Array.from({ length: size }, () => new Uint8Array(size));
  const fn = Array.from({ length: size }, () => new Uint8Array(size));
  const setFn = (r, c, dark) => {
    if (r >= 0 && c >= 0 && r < size && c < size) {
      mod[r][c] = dark ? 1 : 0;
      fn[r][c] = 1;
    }
  };
  const finder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const d = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        setFn(r0 + dr, c0 + dc, dr >= 0 && dr < 7 && dc >= 0 && dc < 7 && (d === 0 || d === 1 || d === 3));
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, (i & 1) === 0);
    setFn(i, 6, (i & 1) === 0);
  }
  for (const r of align) {
    for (const c of align) {
      if ((r < 9 && c < 9) || (r < 9 && c > size - 10) || (r > size - 10 && c < 9)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFn(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }
  for (let i = 0; i < 9; i++) { setFn(8, i, false); setFn(i, 8, false); }
  for (let i = 0; i < 8; i++) { setFn(8, size - 1 - i, false); setFn(size - 1 - i, 8, false); }
  setFn(size - 8, 8, true);

  let bi = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const up = ((right + 1) & 2) === 0;
    for (let i = 0; i < size; i++) {
      const r = up ? size - 1 - i : i;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!fn[r][c]) {
          const bit = bi < all.length * 8 ? (all[bi >> 3] >> (7 - (bi & 7))) & 1 : 0;
          bi++;
          mod[r][c] = bit ^ (((r + c) & 1) === 0 ? 1 : 0);
        }
      }
    }
  }

  // Format bits for ECC-L (01) + Mask 0 (000) -> 0x77C4
  const fmt = 0x77c4;
  for (let i = 0; i <= 5; i++) setFn(8, i, (fmt >> (14 - i)) & 1);
  setFn(8, 7, (fmt >> 8) & 1);
  setFn(8, 8, (fmt >> 7) & 1);
  setFn(7, 8, (fmt >> 6) & 1);
  for (let i = 0; i <= 5; i++) setFn(5 - i, 8, (fmt >> (5 - i)) & 1);
  for (let i = 0; i < 7; i++) setFn(size - 1 - i, 8, (fmt >> (14 - i)) & 1);
  for (let i = 0; i < 8; i++) setFn(8, size - 8 + i, (fmt >> (7 - i)) & 1);

  return { size, mod };
}

export function drawQr(canvas, text) {
  const { size, mod } = encodeQr(text);
  const quiet = 4;
  const total = size + quiet * 2;
  const scale = Math.max(4, Math.floor(220 / total));
  canvas.width = canvas.height = total * scale;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#0b0e11';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (mod[r][c]) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
    }
  }
}
