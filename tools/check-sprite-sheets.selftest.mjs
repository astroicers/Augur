#!/usr/bin/env node
/**
 * `tools/check-sprite-sheets.mjs` 的自測。`node tools/check-sprite-sheets.selftest.mjs`。
 *
 * **為什麼不寫成 jest**：`testMatch` 只涵蓋 `src/**`，寫進去不會被執行；
 * 而把影像檢查塞進 `src/` 會讓交付物驗收寄生在產品碼樹裡（SP-7.13 明文禁止）。
 *
 * **測法**：先造一組**會全綠**的合成素材當基準，再逐條做壞一處，
 * 斷言**紅的正好是那一條**。只驗「壞素材會紅」是不夠的 ——
 * 那連「每一條都恆紅」這種壞掉的檢查都分辨不出來。
 *
 * 本檔也順帶涵蓋 SP-V.1 盲測頁的出題與計分（第 7 節）。放在一起而不是另開一支，
 * 是為了不在 commit 閘門上多加一個步驟 —— 兩者都是「sprite 交付工具自身的回歸測試」。
 *
 * 其中「行列顛倒」那一組是規格 SP-7.3 自己點名的失敗模式：
 * 身體相同、格 4 中性、兩兩相異全部滿足，A/B/D 全綠，但吉祥物看反方向。
 * 它是這支腳本存在的主要理由，所以額外斷言另外三條**維持綠**。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  average,
  AVERAGE_SPEC_VECTORS,
  decodePng,
  encodePng,
  encodeNonConformingPng,
  paeth,
  PAETH_SPEC_VECTORS,
  PngFormatError,
} from './lib/png.mjs';
import { encodeGif } from './lib/gif.mjs';
import { buildManifest, buildSheets, S, SHEET, SP_2_12_MARKS, FIXTURE_GEOMETRY } from './lib/syntheticSheet.mjs';
import {
  CENTER_CELL,
  MIN_QUESTIONS_PER_CELL,
  buildQuestions,
  cellToBackgroundPosition,
  preflightError,
  score,
  verdict,
} from './blind-test/scoring.mjs';
import * as C from './lib/spriteChecks.mjs';
const { CELL_COUNT } = C;
import { runCheck, SENTINEL, ToolError } from './check-sprite-sheets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;

function ok(name, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  ok    ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? '  — ' + detail : ''}`);
  }
}

function runAll(sheets, manifest) {
  const f = [];
  f.push(...C.checkFormatAndHygiene(sheets, manifest));
  f.push(...C.checkHeadImmobility(sheets.directions, manifest));
  const g = C.checkGazeBinding(sheets.directions, manifest);
  f.push(...g.findings);
  f.push(...C.checkOverlayOwnership(sheets, manifest));
  f.push(...C.checkAnchors(sheets.directions, manifest, g.centroids));
  f.push(...C.checkLuminanceAndStroke(sheets.directions, manifest));
  // B2-9 的三條 error 級（SP-2.15 的 checkAlphaBleed 只吐 warn，在 [3c] 另外釘）。
  f.push(...C.checkHem(sheets.directions, manifest));
  f.push(...C.checkOutlineContinuity(sheets.directions, manifest));
  f.push(...C.checkEyeCoverage(sheets, manifest));
  // ⚠️ SP-7.6 必須在這裡。它原本只會吐 warn，所以被漏掉了；2026-09-22 起它也會吐
  // `SP-7.6/眉窗為空` 這個 error（眉毛漏畫是真實的交付失誤，不是對比差）。
  f.push(...C.checkDownsampleReadability(sheets, manifest));
  return f.filter((x) => x.severity === 'error');
}

const ids = (errs) => [...new Set(errs.map((e) => e.id))];

function clone(sheets) {
  return {
    directions: { ...sheets.directions, data: Uint8Array.from(sheets.directions.data) },
    reactions: { ...sheets.reactions, data: Uint8Array.from(sheets.reactions.data) },
  };
}

function put(sheet, cell, x, y, rgba) {
  const ox = (cell % 3) * S;
  const oy = Math.floor(cell / 3) * S;
  const o = ((oy + y) * SHEET + (ox + x)) * 4;
  sheet.data.set(rgba, o);
}

// ===========================================================================
console.log('\n[1] PNG 解碼器（驗收 b —— 原訂的 A1 cutout fixture 已退出版控，改用合成圖）');
// ---------------------------------------------------------------------------
{
  let allSame = true;
  for (const [w, h] of [[1, 1], [7, 3], [37, 23], [256, 129]]) {
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < rgba.length; i++) {
      rgba[i] = (i * 31 + (i % 7) * 97) & 0xff;
    }
    for (let ft = 0; ft <= 4; ft++) {
      const back = decodePng(encodePng(w, h, rgba, ft));
      if (!Buffer.from(back.data).equals(Buffer.from(rgba))) {
        allSame = false;
      }
    }
  }
  ok('五種 filter type × 四種尺寸（含奇數寬）來回逐位元組相同', allSame);

  // ⚠️ **這一段是 round trip 測不到的部分。**
  // `paeth()` 同一支函式同時供 encoder 與 decoder，encode→decode 對任何確定性
  // predictor 都是 identity，所以上面那條「五種 filter type 來回相同」對 predictor
  // 本身的錯誤 100% 隱形。實證：把 tie-break 的 `<=` 改成 `<`（違反 PNG spec §6.6）
  // 或把 Average 改成四捨五入，上面那條都照樣全綠，而外部產生的 PNG 會錯十幾個像素。
  // 下面比對的是**照 spec 虛擬碼手算**的值，不是從本檔實作產生的。
  // ⚠️ **先釘表的長度。** 不釘的話「把表清空」這個突變會讓兩條斷言變成
  // `[].filter(...)` = 空陣列 = 通過 —— 而那兩張表是 `paeth()` / `average()`
  // 的**唯一**覆蓋（round trip 對編解碼共用的錯誤 100% 隱形）。
  // 實測：清空後 selftest 仍然全綠，只是標題印出「0 組」而沒有人看。
  ok(`PAETH_SPEC_VECTORS 至少 11 組（實際 ${PAETH_SPEC_VECTORS.length}）`,
    PAETH_SPEC_VECTORS.length >= 11, '表被清空或刪減，兩條斷言會退化成零覆蓋');
  ok(`AVERAGE_SPEC_VECTORS 至少 9 組（實際 ${AVERAGE_SPEC_VECTORS.length}）`,
    AVERAGE_SPEC_VECTORS.length >= 9, '同上');

  const bad = PAETH_SPEC_VECTORS.filter(([a, b, c, want]) => paeth(a, b, c) !== want);
  ok(
    `Paeth 對 PNG spec §6.6 的 ${PAETH_SPEC_VECTORS.length} 組手算向量全部相符`,
    bad.length === 0,
    bad.map(([a, b, c, w]) => `paeth(${a},${b},${c}) 應為 ${w} 實得 ${paeth(a, b, c)}`).join('; ')
  );

  const badAvg = AVERAGE_SPEC_VECTORS.filter(([a, b, want]) => average(a, b) !== want);
  ok(
    `Average 對 PNG spec §6.5 的 ${AVERAGE_SPEC_VECTORS.length} 組手算向量全部相符（floor 不是四捨五入）`,
    badAvg.length === 0,
    badAvg.map(([a, b, w]) => `average(${a},${b}) 應為 ${w} 實得 ${average(a, b)}`).join('; ')
  );

  // 端到端合成 sheet 一律用 filterType 0，所以被 filter 過的資料列從未走過完整管線。
  // PIL / libpng / Photoshop 會自適應輸出 1/2/3/4，真實交付物一定含這些列。
  {
    let allOk = true;
    const w = 61;
    const h = 37;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < rgba.length; i++) {
      rgba[i] = (i * 53 + ((i / 4) | 0) * 7) & 0xff;
    }
    for (let ft = 1; ft <= 4; ft++) {
      const back = decodePng(encodePng(w, h, rgba, ft));
      if (!Buffer.from(back.data).equals(Buffer.from(rgba))) {
        allOk = false;
      }
    }
    ok('filter type 1–4（非零）的資料列走完整解碼路徑', allOk);
  }

  // 長度：短要擋、**長也要擋**。原本只擋短，於是 IDAT 比 IHDR 多兩列會被靜默截斷接受。
  {
    const w = 8;
    const h = 8;
    const png = encodePng(w, h, new Uint8Array(w * h * 4));
    const chunks = [];
    let off = 8;
    while (off + 8 <= png.length) {
      const len = png.readUInt32BE(off);
      const type = png.toString('latin1', off + 4, off + 8);
      chunks.push({ type, start: off, end: off + 12 + len });
      off += 12 + len;
    }
    const idat = chunks.find((c) => c.type === 'IDAT');
    const zlib = await import('node:zlib');
    const rebuild = (rawBytes) => {
      const body = zlib.deflateSync(rawBytes);
      const head = Buffer.alloc(8);
      head.writeUInt32BE(body.length, 0);
      head.write('IDAT', 4, 'latin1');
      // CRC 用本檔 encoder 的同一套（chunk() 不 export，這裡就地算）
      const table = [];
      for (let n = 0; n < 256; n++) {
        let cc = n;
        for (let k = 0; k < 8; k++) {
          cc = cc & 1 ? 0xedb88320 ^ (cc >>> 1) : cc >>> 1;
        }
        table[n] = cc;
      }
      let crcv = -1;
      const crcBuf = Buffer.concat([head.subarray(4), body]);
      for (let i = 0; i < crcBuf.length; i++) {
        crcv = table[(crcv ^ crcBuf[i]) & 0xff] ^ (crcv >>> 8);
      }
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE((crcv ^ -1) >>> 0, 0);
      return Buffer.concat([png.subarray(0, idat.start), head, body, crc, png.subarray(idat.end)]);
    };
    const stride = w * 4 + 1;
    const tooLong = rebuild(Buffer.alloc(stride * (h + 2)));
    const tooShort = rebuild(Buffer.alloc(stride * (h - 1)));
    const threw = (b) => {
      try {
        decodePng(b);
        return false;
      } catch (e) {
        return e instanceof PngFormatError;
      }
    };
    ok('IDAT 比 IHDR 宣告的短 → 擋下', threw(tooShort));
    ok('IDAT 比 IHDR 宣告的長 → 擋下（原本靜默截斷接受）', threw(tooLong));

    // ⚠️ **上面那條對 `raw.length !== expected` 這個守衛零鑑別力**，實測：
    // 把它整條改成 `if (false)` 之後 selftest 仍然 100% 全綠。
    // 原因是 `+66 bytes` 會先被 `inflateSync` 的 `maxOutputLength`（= expectedRaw + 1）
    // 擋掉，丟的是別的錯。這個守衛**唯一**獨力承接的溢出量正好是 **+1 byte** ——
    // 而那個量之前沒有任何測試。
    ok('IDAT 恰好比宣告的多 1 byte → 仍然擋下（這是長度守衛唯一獨力承接的量）',
      threw(rebuild(Buffer.alloc(stride * h + 1))));

    // ⚠️ **zlib bomb 守衛（`maxOutputLength`）刻意沒有斷言，理由記在這裡。**
    //
    // 它的價值不是「會不會丟錯」—— 拿掉之後照樣丟 PngFormatError（解壓完才發現長度不符）。
    // 契約是**配置量由 IHDR 宣告的尺寸決定，不由壓縮資料決定**，所以要量的是記憶體。
    // 獨立腳本量得到（256 MB bomb，檔案只有 255 KB）：
    //     有守衛 → external +0.3 MB、2 ms、「Cannot create a Buffer larger than 19 bytes」
    //     沒守衛 → external +255.8 MB、212 ms                      ← 850 倍放大
    // 但**在本檔裡量不到**：`threw()` 返回時例外已經解開堆疊、緩衝變成不可達，
    // external 會計在讀取前就歸零，兩側都讀到 ~0。改用 256 MB 也一樣，
    // 而且讓 selftest 由 16 秒變成 34 秒。
    //
    // 一個花 18 秒又沒有鑑別力的斷言不該留，所以這裡只留證據不留斷言。
    // 要複驗就照上面的數字重跑獨立腳本（`zlib.deflateSync(Buffer.alloc(256<<20))`
    // 塞進宣告 2×2 的 IDAT，量 `process.memoryUsage().external` 前後差）。
  }

  // IEND
  {
    const png = encodePng(8, 8, new Uint8Array(8 * 8 * 4));
    const threw = (b) => {
      try {
        decodePng(b);
        return false;
      } catch (e) {
        return e instanceof PngFormatError;
      }
    };
    ok('IEND 被截掉 → 擋下', threw(png.subarray(0, png.length - 12)));
    ok('IEND 之後有垃圾 → 擋下', threw(Buffer.concat([png, Buffer.from([1, 2, 3, 4, 5, 6, 7])])));
  }

  // IHDR 尺寸上界：不得丟 RangeError（呼叫端只認 PngFormatError）
  {
    const png = encodePng(2, 2, new Uint8Array(2 * 2 * 4));
    const huge = Buffer.from(png);
    huge.writeUInt32BE(0x7fffffff, 16); // IHDR width
    huge.writeUInt32BE(0x7fffffff, 20); // IHDR height
    // CRC 會不符 —— 先驗 CRC 擋得下來，再驗 CRC 修好之後尺寸也擋得下來
    let err = null;
    try {
      decodePng(huge);
    } catch (e) {
      err = e;
    }
    ok('宣告 2147483647×2147483647 → PngFormatError（不是 RangeError）', err instanceof PngFormatError, String(err).slice(0, 80));

    // ⚠️ **上面那條走的是 CRC 檢查，不是尺寸守衛** —— 改了 IHDR 卻沒補 CRC，
    // 所以 CRC 先丟錯，`width * height * 4 > MAX_RGBA_BYTES` 那條從來沒被執行過。
    // 實測：把尺寸守衛整條改成 `if (false)` 之後 selftest 仍然 100% 全綠，
    // 而真正的超大 PNG（CRC 合法）會走到 `new Uint8Array(w*h*4)` 丟裸 RangeError，
    // CLI 再把它當成未捕捉的堆疊吐出來 —— 正好是那個守衛存在要避免的事。
    // 這裡把 IHDR 的 CRC 補正確，讓它真的走到尺寸守衛。
    {
      const fixed = Buffer.from(png);
      fixed.writeUInt32BE(0x7fffffff, 16);
      fixed.writeUInt32BE(0x7fffffff, 20);
      // IHDR chunk 的版面：簽章 8 bytes(0–7)、length(8–11)、type(12–15)、
      // data 13 bytes(16–28)、CRC(29–32)。CRC 涵蓋 **type + data** 也就是 12..28。
      // ⚠️ 這裡第一版寫成 12..24 並把 CRC 寫到 25 —— 位移錯了，於是這條斷言
      // 仍然走 CRC 檢查而不是尺寸守衛，**因為錯的理由通過**。
      // 正好是它自己要修的那個毛病；下面那個 mutation 檢查才把它抓出來。
      const tbl = [];
      for (let n = 0; n < 256; n++) {
        let cc = n;
        for (let k = 0; k < 8; k++) {
          cc = cc & 1 ? 0xedb88320 ^ (cc >>> 1) : cc >>> 1;
        }
        tbl[n] = cc;
      }
      let cv = -1;
      for (let i = 12; i < 29; i++) {
        cv = tbl[(cv ^ fixed[i]) & 0xff] ^ (cv >>> 8);
      }
      fixed.writeUInt32BE((cv ^ -1) >>> 0, 29);
      let e2 = null;
      try {
        decodePng(fixed);
      } catch (e) {
        e2 = e;
      }
      ok('CRC 合法的超大 IHDR → PngFormatError（不是裸 RangeError）',
        e2 instanceof PngFormatError, String(e2).slice(0, 90));

      // ⚠️ 上面那條**仍然不是**在測尺寸守衛：2147483647² 會讓 `maxOutputLength`
      // 的值本身超出 Node 的合法範圍，inflateSync 先丟錯（實測訊息是
      // 「options.maxOutputLength is out of range」），也被包成 PngFormatError。
      // 尺寸守衛真正獨力承接的是**中間區段** —— RGBA 超過 256 MiB 上限、
      // 但 maxOutputLength 仍在合法範圍內。沒有它的話會先配置幾百 MB 才失敗。
      // 所以這裡比對**訊息**：那是這個守衛的對外契約，也是分辨「哪一條擋下來的」
      // 唯一可靠的訊號。
      {
        const mid = Buffer.from(png);
        mid.writeUInt32BE(10000, 16);
        mid.writeUInt32BE(10000, 20); // 10000×10000×4 = 400 MB > 256 MiB
        let cv2 = -1;
        for (let i = 12; i < 29; i++) {
          cv2 = tbl[(cv2 ^ mid[i]) & 0xff] ^ (cv2 >>> 8);
        }
        mid.writeUInt32BE((cv2 ^ -1) >>> 0, 29);
        let e3 = null;
        try {
          decodePng(mid);
        } catch (e) {
          e3 = e;
        }
        ok('10000×10000（400 MB）→ 由尺寸守衛擋下，訊息指名上限',
          e3 instanceof PngFormatError && /超過上限/.test(String(e3.message)),
          String(e3 && e3.message).slice(0, 90));
      }
    }
  }

  const rejects = (opts) => {
    try {
      decodePng(encodeNonConformingPng(opts));
      return false;
    } catch (e) {
      return e instanceof PngFormatError;
    }
  };
  ok('colour type 2 被擋下', rejects({ width: 8, height: 8, colourType: 2 }));
  ok('interlace = 1 被擋下', rejects({ width: 8, height: 8, colourType: 6, interlace: 1 }));
  ok('bit depth 16 被擋下', rejects({ width: 8, height: 8, colourType: 6, bitDepth: 16 }));
}

// ===========================================================================
console.log('\n[1b] GIF 寫出器（先前是零覆蓋 —— 唯一的斷言是「有四個檔且其中一個是 .gif」）');
// ---------------------------------------------------------------------------
/**
 * 獨立寫的 GIF 讀取器，當 `gif.mjs` 的 oracle。
 *
 * **為什麼要自己寫一個**：先前唯一的 GIF 斷言是
 * `produced.length === 4 && produced.some(f => f.endsWith('.gif'))` ——
 * 不開檔、不數格、不讀像素。實測兩個突變都讓 selftest 維持全綠而產出任何解碼器
 * 都打不開的檔：(a) `CLEAR_EVERY` 254→255；(b) `Buffer.from([8])` 改成
 * `Buffer.from([bits])`（看起來像 cleanup，而且因為出貨呼叫點的調色盤剛好是 8-bit，
 * **依構造不可能被舊測試看見**）。
 *
 * 這裡實作的是**真正的 LZW 解碼**（含字典成長），不是針對「未壓縮」寫法的特例判讀 ——
 * 特例判讀會跟著編碼器一起錯。
 */
function readGif(buf) {
  if (buf.toString('latin1', 0, 6) !== 'GIF89a') {
    throw new Error('magic 不是 GIF89a：' + buf.toString('latin1', 0, 6));
  }
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  const packed = buf[10];
  const hasGct = (packed & 0x80) !== 0;
  const gctBits = (packed & 0x07) + 1;
  const gctSize = 1 << gctBits;
  let off = 13;
  const gct = [];
  if (hasGct) {
    for (let i = 0; i < gctSize; i++) {
      gct.push([buf[off + i * 3], buf[off + i * 3 + 1], buf[off + i * 3 + 2]]);
    }
    off += gctSize * 3;
  }
  const frames = [];
  let loop = null;
  let pendingDelay = 0;
  let pendingPacked = 0;
  const subBlocks = () => {
    const parts = [];
    for (;;) {
      const n = buf[off++];
      if (n === 0) {
        break;
      }
      parts.push(buf.subarray(off, off + n));
      off += n;
    }
    return Buffer.concat(parts);
  };
  while (off < buf.length) {
    const b = buf[off];
    if (b === 0x3b) {
      off++;
      break;
    }
    if (b === 0x21) {
      const label = buf[off + 1];
      off += 2;
      if (label === 0xf9) {
        const n = buf[off];
        // ⚠️ packed byte 先前沒讀，於是「把透明旗標打開」這個突變靜悄悄過去 ——
        // 而那會讓所有用到調色盤索引 0 的像素在瀏覽器裡變成透明（平塗圖裡那是大面積），
        // 看診斷圖的人只會看到吉祥物身上破了洞，而且無從得知是編碼器不是畫稿造成的。
        pendingPacked = buf[off + 1];
        pendingDelay = buf.readUInt16LE(off + 2);
        off += n + 1;
        if (buf[off] === 0) {
          off++;
        }
      } else if (label === 0xff) {
        const n = buf[off];
        const app = buf.toString('latin1', off + 1, off + 1 + 11);
        off += n + 1;
        const data = subBlocks();
        if (app === 'NETSCAPE2.0' && data.length >= 3) {
          loop = data.readUInt16LE(1);
        }
      } else {
        off += buf[off] + 1;
        subBlocks();
      }
      continue;
    }
    if (b !== 0x2c) {
      throw new Error('未預期的 block 0x' + b.toString(16) + ' @ ' + off);
    }
    // ⚠️ left/top 先前沒讀。把 left 改成 5 之後 PIL 會把畫布開成 42×23 而不是 37×23、
    // 每一格往右位移 —— 而 selftest 完全沒感覺。
    const fx = buf.readUInt16LE(off + 1);
    const fy = buf.readUInt16LE(off + 3);
    const fw = buf.readUInt16LE(off + 5);
    const fh = buf.readUInt16LE(off + 7);
    const lctFlag = (buf[off + 9] & 0x80) !== 0;
    off += 10;
    if (lctFlag) {
      throw new Error('本編碼器不該產出 local colour table');
    }
    const minCodeSize = buf[off++];
    const data = subBlocks();

    // --- LZW 解碼 ---
    const clear = 1 << minCodeSize;
    const end = clear + 1;
    let codeSize = minCodeSize + 1;
    let dict = [];
    const reset = () => {
      dict = [];
      for (let i = 0; i < clear; i++) {
        dict.push([i]);
      }
      dict.push(null, null);
      codeSize = minCodeSize + 1;
    };
    reset();
    let prev = null;
    const out = [];
    const clearGaps = [];
    let sinceClear = 0;
    let bitPos = 0;
    const readCode = () => {
      let v = 0;
      for (let i = 0; i < codeSize; i++) {
        const byte = data[bitPos >> 3];
        if (byte === undefined) {
          return null;
        }
        v |= ((byte >> (bitPos & 7)) & 1) << i;
        bitPos++;
      }
      return v;
    };
    for (;;) {
      const code = readCode();
      if (code === null || code === end) {
        break;
      }
      if (code === clear) {
        if (prev !== null) {
          clearGaps.push(sinceClear);
        }
        sinceClear = 0;
        reset();
        prev = null;
        continue;
      }
      let entry;
      if (code < dict.length && dict[code]) {
        entry = dict[code];
      } else if (prev) {
        entry = prev.concat(prev[0]);
      } else {
        throw new Error(`INVALID CODE ${code}（已解出 ${out.length} 個索引）`);
      }
      out.push(...entry);
      sinceClear++;
      if (prev) {
        dict.push(prev.concat(entry[0]));
        if (dict.length === 1 << codeSize && codeSize < 12) {
          codeSize++;
        }
      }
      prev = entry;
    }
    frames.push({ x: fx, y: fy, width: fw, height: fh, minCodeSize, indices: out, delayCs: pendingDelay, packed: pendingPacked, clearGaps });
  }
  return { width, height, gct, gctBits, frames, loop };
}

{
  const W = 37;
  const H = 23;
  const mk = (seed) => {
    const a = new Uint8Array(W * H * 4);
    for (let p = 0; p < W * H; p++) {
      const c = [[24, 27, 31], [240, 224, 208], [64, 80, 128], [200, 40, 40]][(p * seed) % 4];
      a[p * 4] = c[0];
      a[p * 4 + 1] = c[1];
      a[p * 4 + 2] = c[2];
      a[p * 4 + 3] = 255;
    }
    return a;
  };
  const frames = [mk(1), mk(3)];
  const gif = encodeGif({ width: W, height: H, frames, delayCs: 40 });
  let g = null;
  let err = null;
  try {
    g = readGif(gif);
  } catch (e) {
    err = e;
  }
  ok('GIF 解得開（獨立 LZW 解碼器）', g !== null, String(err));

  if (g) {
    ok('尺寸與格數正確', g.width === W && g.height === H && g.frames.length === 2,
      `${g.width}x${g.height} / ${g.frames.length} 格`);
    ok('NETSCAPE2.0 無限循環', g.loop === 0, String(g.loop));
    ok('每格延遲正確', g.frames.every((f) => f.delayCs === 40), g.frames.map((f) => f.delayCs).join(','));

    // ⚠️ 以下兩條先前**完全沒有** —— 讀取器根本沒解這些欄位，
    // 於是把它們寫壞的突變一條都不會紅，而產出的 GIF 在瀏覽器／PIL 裡是明顯壞的。
    ok('image descriptor 的位置與尺寸正確（left/top = 0，寬高等於畫布）',
      g.frames.every((f) => f.x === 0 && f.y === 0 && f.width === W && f.height === H),
      g.frames.map((f) => `${f.x},${f.y} ${f.width}×${f.height}`).join(' | '));
    ok('GCE 的透明旗標關閉（打開會讓索引 0 的像素整片變透明）',
      g.frames.every((f) => (f.packed & 0x01) === 0),
      g.frames.map((f) => '0x' + f.packed.toString(16)).join(','));

    // ⚠️ **超過 256 色的路徑（cubePalette + 6×6×6 量化）先前零覆蓋。**
    // 而真實交付一定走這條 —— 抗鋸齒的 sheet 有數千個相異色，
    // 所以 .sprite-check/ 裡那張給人看的診斷 GIF 每一次都經過它。
    // 實測：把 `table[i*3]` 改成 `table[i*3+2]`（紅通道從不寫入）或把
    // `r*36 + g*6 + b` 改成 `b*36 + g*6 + r`（RG B 對調），selftest 都照樣全綠。
    {
      const N = 40; // 40×40 = 1600 個相異色，穩穩超過 256
      const rgba = new Uint8Array(N * N * 4);
      for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
          const o = (y * N + x) * 4;
          // 三個通道各自獨立變化 —— 通道寫錯或順序對調都會讓還原色偏掉。
          rgba[o] = Math.round((x / (N - 1)) * 255);
          rgba[o + 1] = Math.round((y / (N - 1)) * 255);
          rgba[o + 2] = Math.round(((x + y) / (2 * N - 2)) * 255);
          rgba[o + 3] = 255;
        }
      }
      const gif = encodeGif({ width: N, height: N, frames: [rgba], delayCs: 40 });
      const gg = readGif(gif);
      ok('超過 256 色 → 走 cubePalette，調色盤是 216 色的 6×6×6 立方',
        gg.gct.length >= 216 && gg.gct[215] !== undefined,
        `gct ${gg.gct.length} 色`);

      // 逐像素比對還原色與原色的距離。6×6×6 立方的最大量化誤差是半格 = 25.5/通道，
      // 所以合格的還原每個通道都該在 26 以內；通道寫錯或順序對調會遠遠超過。
      let worst = 0;
      const idx = gg.frames[0].indices;
      for (let p = 0; p < idx.length; p++) {
        const c = gg.gct[idx[p]];
        for (let k = 0; k < 3; k++) {
          worst = Math.max(worst, Math.abs(c[k] - rgba[p * 4 + k]));
        }
      }
      ok('6×6×6 量化的逐通道誤差 ≤ 26（半格）—— 通道寫錯或 RGB 對調會遠超過',
        worst <= 26, `最大誤差 ${worst}`);
    }

    // LZW min code size：出貨呼叫點的調色盤剛好是 8-bit，所以寫成 `bits` 也會過 ——
    // 這裡用一個**只有 4 色**的輸入，bits 會是 2，把兩者分開。
    ok('LZW min code size 恆為 8（不是跟著調色盤大小走）',
      g.frames.every((f) => f.minCodeSize === 8),
      'minCodeSize=' + g.frames.map((f) => f.minCodeSize).join(',') + ' / gctBits=' + g.gctBits);

    // 逐像素：解出的索引經全域調色盤還原，必須與輸入的 RGB 逐位元組相同
    let mismatch = 0;
    g.frames.forEach((f, fi) => {
      const src = frames[fi];
      for (let p = 0; p < W * H; p++) {
        const c = g.gct[f.indices[p]] || [-1, -1, -1];
        if (c[0] !== src[p * 4] || c[1] !== src[p * 4 + 1] || c[2] !== src[p * 4 + 2]) {
          mismatch++;
        }
      }
    });
    ok('逐像素還原與輸入相同', mismatch === 0, `${mismatch} 個像素不符`);

    // clear code 節奏：解碼端字典每個碼長一格，254 是讓它永遠碰不到 512 的上限
    const gaps = g.frames.flatMap((f) => f.clearGaps);
    ok('clear code 每 254 個碼出現一次', gaps.length > 0 && gaps.every((n) => n === 254),
      '實際間隔：' + [...new Set(gaps)].join(','));
  }

  // 大圖：跨越數百次 clear。先前的測試只驗過一格 851 像素，碰不到字典成長的邊界。
  {
    const N = 400;
    const big = new Uint8Array(N * N * 4);
    for (let p = 0; p < N * N; p++) {
      const v = (p * 7) % 251;
      big[p * 4] = v;
      big[p * 4 + 1] = (v * 3) % 251;
      big[p * 4 + 2] = (v * 5) % 251;
      big[p * 4 + 3] = 255;
    }
    const gif = encodeGif({ width: N, height: N, frames: [big], delayCs: 10 });
    let bad = -1;
    try {
      const g2 = readGif(gif);
      bad = 0;
      const f = g2.frames[0];
      if (f.indices.length !== N * N) {
        bad = Math.abs(f.indices.length - N * N);
      }
    } catch (e) {
      bad = -1;
      ok('400×400（約 630 次 clear）解得開', false, String(e).slice(0, 90));
    }
    if (bad >= 0) {
      ok(`400×400（${Math.floor((N * N) / 254)} 次 clear）解出的索引數正確`, bad === 0, `差 ${bad} 個`);
    }
  }
}

// ===========================================================================
console.log('\n[2] 基準：合成素材必須全綠');
// ---------------------------------------------------------------------------
const manifest = buildManifest();
const base = buildSheets();
{
  const errs = runAll(base, manifest);
  ok('基準素材 0 項素材違規', errs.length === 0, ids(errs).join(', '));
}

// ===========================================================================
console.log('\n[2b] 從未被本檔呼叫過的函式（2026-09-29 變異測試：多個存活變異體的來源）');
// ---------------------------------------------------------------------------
{
  // checkFileSize —— 三個存活變異體（單張預算 ×2、error→warn、合計 ×99）全因它零呼叫。
  const per = manifest.budget.perSheetBytes;
  const overPer = C.checkFileSize({ directions: per + 1, reactions: 1000 }, manifest);
  ok('checkFileSize：單張超 1 byte → SP-7.8/單張體積 error',
    overPer.length === 1 && overPer[0].id === 'SP-7.8/單張體積' && overPer[0].severity === 'error',
    JSON.stringify(overPer.map((f) => [f.id, f.severity])));
  const half = Math.floor(manifest.budget.totalBytes / 2) + 1;
  const overTotal = C.checkFileSize({ directions: Math.min(per, half), reactions: Math.min(per, half) }, manifest);
  ok('checkFileSize：單張皆合規但合計超 → SP-7.8/合計體積',
    overTotal.some((f) => f.id === 'SP-7.8/合計體積' && f.severity === 'error'),
    JSON.stringify(overTotal.map((f) => f.id)));
  ok('checkFileSize：兩張皆遠低於上限 → 零 finding',
    C.checkFileSize({ directions: 1000, reactions: 1000 }, manifest).length === 0, '');

  // windowRect —— 四個邊都要釘。變異測試：x0 round→floor、x1/y1 round→ceil 都活著。
  const r = C.windowRect({ x0: 0.33, x1: 0.66, y0: 0.33, y1: 0.66 }, 512);
  ok('windowRect 四邊都是 round（169/338/169/338）',
    r.x0 === 169 && r.x1 === 338 && r.y0 === 169 && r.y1 === 338, JSON.stringify(r));
  // ⚠️ 上面那組的小數部分都是 .96/.92 ≥ 0.5 —— ceil 與 round 在它上面**恆等**，
  // 「x1/y1 round→ceil」的變異體對它免疫（2026-09-29 複審實測 152/152 全綠存活）。
  // 補一組小數 < 0.5 的探測值把 ceil 與 round 分開：0.331·512 = 169.472。
  const r2 = C.windowRect({ x0: 0.331, x1: 0.661, y0: 0.331, y1: 0.661 }, 512);
  ok('windowRect 對小數 < 0.5 的邊也是 round 不是 ceil（169/338，非 170/339）',
    r2.x0 === 169 && r2.x1 === 338 && r2.y0 === 169 && r2.y1 === 338, JSON.stringify(r2));

  // relativeLuminance —— 通道權重次序。變異測試把 (r,g,b) 換 (b,g,r) 仍全綠。
  const lg = C.relativeLuminance(0, 255, 0);
  const lr = C.relativeLuminance(255, 0, 0);
  const lb = C.relativeLuminance(0, 0, 255);
  ok('relativeLuminance 權重次序 G > R > B（0.7152 / 0.2126 / 0.0722）',
    lg > lr && lr > lb && Math.abs(lg - 0.7152) < 1e-4, lg.toFixed(4) + '/' + lr.toFixed(4) + '/' + lb.toFixed(4));

  // cellView 的出界守門 —— 拿掉後讀的是**鄰格**的像素。
  const v4 = C.cellView(base.directions, 4, manifest.sheet);
  const midY = Math.floor(manifest.sheet.cellPx / 2);
  // 出界座標的選擇有講究：無守門時 px(cellPx + k, y) 算出的 offset 恰是
  // **cell 5 的 (k, y)** —— 所以 k 要選在鄰格剪影內（k=200, y=256 實測 alpha 255），
  // 否則鄰格該處本來就是 0，守門拿掉了測試照樣綠（第一版就是這樣白寫的）。
  const inside5 = C.cellView(base.directions, 5, manifest.sheet).px(200, midY);
  ok('cellView 出界（x = cellPx+200）回全 0，即使無守門時會讀到的鄰格位置有內容',
    JSON.stringify(v4.px(manifest.sheet.cellPx + 200, midY)) === '[0,0,0,0]' && inside5[3] !== 0,
    '出界讀到 ' + JSON.stringify(v4.px(manifest.sheet.cellPx + 200, midY)) + '，鄰格 alpha=' + inside5[3]);
  ok('cellView 出界（負座標）回全 0', JSON.stringify(v4.px(-1, midY)) === '[0,0,0,0]', '');

  // intentionally_empty 的底線拼法（行為級 —— declaredEmpty 未 export）。
  const emptied = clone(base);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      emptied.reactions.data[(y * SHEET + x) * 4 + 3] = 0;
    }
  }
  const mUnder = JSON.parse(JSON.stringify(manifest));
  mUnder.intentionallyEmpty = [];
  mUnder.intentionally_empty = [{ sheet: 'reactions', cell: 0 }];
  const fUnder = C.checkOverlayOwnership(emptied, mUnder).filter((f) => f.cell === 0);
  ok('底線拼法 intentionally_empty 的宣告必須生效（規格用的就是這個拼法）',
    !fUnder.some((f) => f.id === 'SP-7.4/空格'), JSON.stringify(fUnder.map((f) => f.id)));
  const mNone = JSON.parse(JSON.stringify(mUnder));
  mNone.intentionally_empty = [];
  const fNone = C.checkOverlayOwnership(emptied, mNone).filter((f) => f.cell === 0);
  ok('未宣告時清空的格必須紅 SP-7.4/空格（上一條的反方向）',
    fNone.some((f) => f.id === 'SP-7.4/空格'), JSON.stringify(fNone.map((f) => f.id)));
}

// ===========================================================================
console.log('\n[2c] fixture 自己畫的描邊寬度（不經估計器）');
// ---------------------------------------------------------------------------
{
  // 估計器與 fixture 互相校準是循環論證：2026-10-01 之前 fixture 的描邊從核心
  // **像素中心**量距，真實寬度比宣告窄 ~0.23px，而電池照樣 20/20 —— 估計器
  // 讀得「準」，因為兩邊錯在同一個方向。這一段用一把**獨立的尺**量 fixture：
  // 沿頭部橢圓的解析法線（不是遮罩梯度），對 1-bit 渲染的像素做線積分，
  // 取大量法線的**平均**（不是眾數）。法線起點在各種次像素相位上，
  // 像素場的線積分對相位平均是無偏的。
  const { head: Hd, bodyTopY } = FIXTURE_GEOMETRY;
  const strokeRgbFx = [0x6e, 0x76, 0x81];
  const fixtureWidth = (sheets, cell) => {
    const d = sheets.directions;
    const ox = (cell % 3) * S;
    const oy = Math.floor(cell / 3) * S;
    const isStroke = (X, Y) => {
      const px = Math.floor(X);
      const py = Math.floor(Y);
      if (px < 0 || py < 0 || px >= S || py >= S) {
        return 0;
      }
      const o = ((oy + py) * SHEET + ox + px) * 4;
      return d.data[o + 3] === 255 && d.data[o] === strokeRgbFx[0] && d.data[o + 1] === strokeRgbFx[1] &&
        d.data[o + 2] === strokeRgbFx[2] ? 1 : 0;
    };
    let sum = 0;
    let n = 0;
    for (let k = 0; k < 600; k++) {
      // 上半弧（遠離身體），參數角 t ∈ (π+0.25, 2π−0.25)
      const t = Math.PI + 0.25 + ((Math.PI - 0.5) * (k + 0.5)) / 600;
      const ex = Hd.cx + Hd.rx * Math.cos(t);
      const ey = Hd.cy + Hd.ry * Math.sin(t);
      if (ey > bodyTopY - 40) {
        continue;
      }
      // 外法線 ∝ (cos t / rx, sin t / ry)
      let nx = Math.cos(t) / Hd.rx;
      let ny = Math.sin(t) / Hd.ry;
      const L = Math.hypot(nx, ny);
      nx /= L;
      ny /= L;
      let acc = 0;
      const step = 0.02;
      for (let u = -3; u <= 16; u += step) {
        acc += isStroke(ex + nx * u, ey + ny * u);
      }
      sum += acc * step;
      n++;
    }
    return sum / n;
  };
  for (const [label, opts, want] of [
    ['預設（宣告 8.192）', { alphaRampPx: 0 }, 8.192],
    ['strokePx 7.4（電池 R 列）', { alphaRampPx: 0, strokePx: 7.4 }, 7.4],
    ['strokePx 9.0（電池 S 列）', { alphaRampPx: 0, strokePx: 9.0 }, 9.0],
  ]) {
    const w = fixtureWidth(buildSheets(opts), 4);
    ok(`fixture 實際畫出的描邊寬 ≈ 宣告值：${label} → ${w.toFixed(3)}`, Math.abs(w - want) <= 0.06,
      `差 ${(w - want).toFixed(3)} px（容許 ±0.06）`);
  }
}

// ===========================================================================
console.log('\n[3] 變異體：做壞一處，紅的必須是那一條');
// ---------------------------------------------------------------------------
const mutants = [
  {
    name: 'SP-7.1 外緣透明帶被畫到',
    expect: 'SP-7.1/透明帶',
    apply: (s) => put(s.directions, 0, 3, 3, [255, 0, 0, 255]),
  },
  {
    name: 'SP-7.1 黑邊 matte（預乘 alpha 的指紋）',
    expect: 'SP-7.1/黑邊matte',
    apply: (s) => {
      for (let y = 200; y < 260; y++) {
        for (let x = 200; x < 260; x++) {
          put(s.directions, 0, x, y, [0, 0, 0, 128]);
        }
      }
    },
  },
  {
    name: 'SP-7.1 兩格逐位元組相同',
    expect: 'SP-7.1/重複格',
    apply: (s) => {
      for (let y = 0; y < S; y++) {
        const src = (y * SHEET + S) * 4;
        s.directions.data.copyWithin((y * SHEET + 2 * S) * 4, src, src + S * 4);
      }
    },
  },
  {
    name: 'SP-7.2 眼窗外有一個像素動了',
    expect: 'SP-7.2/頭部不動',
    apply: (s) => put(s.directions, 0, 256, 400, [255, 0, 0, 255]),
  },
  {
    name: 'SP-7.3 純水平格帶了垂直漂移',
    expect: 'SP-7.3/殘差Y',
    sheets: () =>
      buildSheets({
        perCellGaze: [[-12, -8], [0, -8], [12, -8], [-12, 4], [0, 0], [12, 0], [-12, 8], [0, 8], [12, 8]],
      }),
  },
  {
    name: 'SP-7.4 嘴型幀畫出了嘴窗 M',
    expect: 'SP-7.4/視窗產權',
    apply: (s) => put(s.reactions, 4, 256, 220, [0, 0, 16, 255]),
  },
  {
    name: 'SP-6.6 覆蓋層畫到斗篷上',
    expect: 'SP-6.6/皮膚遮罩',
    apply: (s) => put(s.reactions, 1, 150, 400, [0, 0, 16, 255]),
  },
  {
    name: 'SP-7.4 眨眼吃到眉窗 B',
    expect: 'SP-7.4/眨眼吃眉',
    apply: (s) => put(s.reactions, 6, 256, 150, [226, 200, 177, 255]),
  },
  {
    // 整片半透明讀不出虹膜色（合成後是偏眼瞼色的混色），所以走的是核心平均 alpha 那一條。
    name: 'SP-7.4 眨眼修補塊半透明',
    expect: 'SP-7.4/眨眼半透明',
    apply: (s) => {
      for (let y = 0; y < S; y++) {
        for (let x = 0; x < S; x++) {
          const o = ((Math.floor(6 / 3) * S + y) * SHEET + ((6 % 3) * S + x)) * 4;
          if (s.reactions.data[o + 3] === 255) {
            s.reactions.data[o + 3] = 200;
          }
        }
      }
    },
  },
  {
    name: 'SP-7.5 整個角色橫移 6px（錨點）',
    expect: 'SP-7.5/臉中軸',
    apply: (s) => {
      for (let y = SHEET - 1; y >= 0; y--) {
        const row = s.directions.data.subarray(y * SHEET * 4, (y + 1) * SHEET * 4);
        row.copyWithin(6 * 4, 0, (SHEET - 6) * 4);
        row.fill(0, 0, 6 * 4);
      }
    },
  },
  {
    name: 'SP-7.7 斗篷暗到掉出亮度夾制下限',
    expect: 'SP-7.7/亮度夾制',
    apply: (s) => {
      const d = s.directions.data;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i] === 0x40 && d[i + 1] === 0x50 && d[i + 2] === 0x80) {
          // 刻意**不用**接近線稿色的暗色。線稿豁免的容差是 ±24 RGB，
          // `#101018` 落在 `#000010` 的容差內會被合法豁免 —— 那會讓這個變異體
          // 測不到亮度夾制，而是測到豁免清單。`#0A2A0A` 的 L = 0.017，
          // 一樣低於下限 0.047，但離線稿色 42 個階，不在任何豁免範圍內。
          d[i] = 0x0a;
          d[i + 1] = 0x2a;
          d[i + 2] = 0x0a;
        }
      }
    },
  },
  {
    name: 'SP-7.7 描邊只畫了一半寬',
    expect: 'SP-7.7/描邊寬度',
    sheets: () => buildSheets({ strokePx: 0.008 * S }),
  },
  // ⬇️ 以下八條是 2026-09-22 複審抓到的缺陷，每一條都配一個變異體 ——
  //    沒有變異體的檢查等於沒驗過，而這一批當初就是這樣溜過去的。
  {
    name: 'SP-7.4 BMK 格把不透明線稿畫進眼窗 E（K 曾被當成整個安全框）',
    expect: 'SP-7.4/視窗產權',
    apply: (s) => {
      for (let dy = -6; dy <= 6; dy++) {
        for (let dx = -6; dx <= 6; dx++) {
          put(s.reactions, 1, Math.round(0.41 * S) + dx, Math.round(0.38 * S) + dy, [0, 0, 16, 255]);
        }
      }
    },
  },
  {
    name: 'SP-6.6 覆蓋層畫在下巴以下的鎖骨（膚色，但不是臉）',
    expect: 'SP-6.6/皮膚遮罩',
    apply: (s) => {
      for (let dy = -5; dy <= 5; dy++) {
        for (let dx = -5; dx <= 5; dx++) {
          put(s.reactions, 1, 256 + dx, Math.round(0.6 * S) + 43 + dy, [0, 0, 16, 255]);
        }
      }
    },
  },
  {
    name: 'SP-7.4 眨眼格被挖成棋盤狀的洞（半透的眼瞼）',
    expect: 'SP-7.4/眨眼不透明',
    apply: (s) => {
      for (let y = 0; y < S; y++) {
        for (let x = 0; x < S; x++) {
          const o = ((Math.floor(6 / 3) * S + y) * SHEET + ((6 % 3) * S + x)) * 4;
          if (s.reactions.data[o + 3] === 255 && (x + y) % 2 === 0) {
            s.reactions.data[o + 3] = 0;
          }
        }
      }
    },
  },
  // ⚠️ 這裡一度有一條 `SP-7.4 透明像素帶了顏色酬載（預乘匯出的指紋）`，突變是
  // `put(s.reactions, 4, 100, 100, [255, 0, 255, 0])`。它會轉紅，但**釘住的是錯的行為**：
  // `[255,0,255,0]` 是直通道的指紋（SP-2.13 要求、SP-2.15 強制產生），預乘匯出在數學上
  // 永遠產不出這個值 —— 標籤與被測物不符。與該檢查一起刪，理由見 spriteChecks.mjs 同處。
  // 預乘的真正指紋（半透明且 RGB 純黑）由 SP-7.1/黑邊matte 以正確極性擋著，仍有斷言。
  {
    name: 'SP-7.5 呆毛超過 SP-2.3 的 0.048·S 上限',
    expect: 'SP-7.5/頭頂',
    apply: (s) => {
      for (let c = 0; c < CELL_COUNT; c++) {
        for (let y = Math.round(0.02 * S); y < Math.round(0.082 * S); y++) {
          for (let x = 250; x < 262; x++) {
            put(s.directions, c, x, y, [0x9f, 0xb4, 0xcc, 255]);
          }
        }
      }
    },
  },
  {
    // 改由瞳距承接：絕對的單眼 X 同時吃「遮擋」與「移位」、分不開，所以只留 warn；
    // 瞳距與中點對稱對眼瞼遮擋免疫，卻照樣抓得到移位（8px → 容差的 3.9 倍）。
    name: 'SP-7.5 左瞳心右移 8px（瞳距變窄，合併質心看不出來）',
    expect: 'SP-7.5/瞳距',
    apply: (s) => {
      const iris = [0x6a, 0x4f, 0xd0];
      for (let c = 0; c < CELL_COUNT; c++) {
        const ox = (c % 3) * S;
        const oy = Math.floor(c / 3) * S;
        for (let y = 0; y < S; y++) {
          for (let x = 0; x < 256; x++) {
            const o = ((oy + y) * SHEET + ox + x) * 4;
            const d = s.directions.data;
            if (Math.abs(d[o] - iris[0]) < 10 && Math.abs(d[o + 1] - iris[1]) < 10 && Math.abs(d[o + 2] - iris[2]) < 10) {
              d[o] = 0xf8;
              d[o + 1] = 0xf8;
              d[o + 2] = 0xf8;
            }
          }
        }
        const dx = ((c % 3) - 1) * 12;
        const dy = (Math.floor(c / 3) - 1) * 8;
        for (let y = -12; y <= 12; y++) {
          for (let x = -12; x <= 12; x++) {
            if (x * x + y * y <= 144) {
              put(s.directions, c, Math.round(0.41 * S) + 8 + dx + x, Math.round(0.38 * S) + dy + y, [...iris, 255]);
            }
          }
        }
      }
    },
  },
  {
    // ⚠️ 先前唯一的預乘檢查是「半透明且 RGB 純黑」，而它**抓不到真正的預乘**：
    // 實測 11,970 個半透明預乘像素，純黑 0 個。算術上 `round(c*a/255)===0`
    // 要求 `c*a < 127.5`，淺色（膚、髮）在任何可見 alpha 下都不滿足。
    // 而 SP-7.4 移除一條檢查時寫的理由正是「預乘由黑邊matte 以正確極性接住」——
    // 那句話是錯的，這條變異體把它釘住。
    name: 'SP-2.13 預乘 alpha 匯出（抗鋸齒 + premultiply）',
    expect: 'SP-7.1/預乘alpha',
    apply: (s) => antialiasEdge(s, true),
  },
  {
    // 改由**形狀**承接。遮罩大小比率擋不住這個 —— 本機重現：塗 8 欄（183 px）時
    // 質心由 +12.00 被拉到 −7.99、比率 1.202 < 上限 1.25，A–H **全部綠燈**。
    // 規格原本宣稱「要翻 sign 需要 ≥36% 膨脹」，實測 20.2% 就夠（複審是 10.8%）。
    name: 'SP-7.3 內容看反方向 + 眼窗污染掩蓋（sign 檢查被騙過，靠形狀擋下）',
    expect: 'SP-7.3/眼窗雜塊',
    sheets: () => {
      // 格 3 應看左(-12)，畫成看右(+12)，再於眼窗左側畫一片容差內的同色像素
      // 把質心拉回負值 —— 第 3 點的 sign 檢查會被騙過去。
      const s = buildSheets({
        perCellGaze: [[-12, -8], [0, -8], [12, -8], [12, 0], [0, 0], [12, 0], [-12, 8], [0, 8], [12, 8]],
      });
      for (let y = Math.round(0.345 * S); y < Math.round(0.362 * S); y++) {
        for (let x = Math.round(0.29 * S); x < Math.round(0.41 * S); x++) {
          put(s.directions, 3, x, y, [0x8a, 0x6f, 0xd0, 255]);
        }
      }
      return s;
    },
  },
  {
    name: 'SP-7.6 眉窗整個透明（量測失敗，不是對比差）',
    expect: 'SP-7.6/眉窗為空',
    apply: (s) => {
      const B = { y0: Math.round(0.255 * S), y1: Math.round(0.33 * S), x0: Math.round(0.28 * S), x1: Math.round(0.72 * S) };
      for (const sheet of [s.directions, s.reactions]) {
        for (let c = 0; c < CELL_COUNT; c++) {
          for (let y = B.y0; y < B.y1; y++) {
            for (let x = B.x0; x < B.x1; x++) {
              const o = ((Math.floor(c / 3) * S + y) * SHEET + ((c % 3) * S + x)) * 4;
              sheet.data[o + 3] = 0;
            }
          }
        }
      }
    },
  },

  // ⬇️ ROADMAP B2-9：第一版暫定圖（commit 7f8933a）同時違反這幾條而 SPRITE-CHECK 全綠，
  //    合成基準自己也違反其中兩條（下襬、眨眼修補塊）—— 基準已改，這裡是紅方向。
  {
    name: 'SP-2.8 沿下襬描邊、不透明一路到 0.902·S（第一版暫定圖與舊 fixture 的形狀）',
    expect: 'SP-2.8/下襬不透明',
    sheets: () => buildSheets({ hemStroke: true }),
  },
  {
    name: 'SP-6.5 下襬漸隱區畫了一道半透明的描邊色（沒有 α=255，只違反 SP-6.5）',
    expect: 'SP-6.5/下襬描邊',
    apply: (s) => {
      for (let c = 0; c < CELL_COUNT; c++) {
        for (let y = 470; y < 475; y++) {
          for (let x = 180; x < 330; x++) {
            put(s.directions, c, x, y, [0x6e, 0x76, 0x81, 200]);
          }
        }
      }
    },
  },
  {
    name: 'SP-2.8 0.955·S 以下還有淡淡的像素',
    expect: 'SP-2.8/下襬未清空',
    apply: (s) => {
      for (let c = 0; c < CELL_COUNT; c++) {
        for (let x = 200; x < 300; x++) {
          put(s.directions, c, x, 492, [0x40, 0x50, 0x80, 40]);
        }
      }
    },
  },
  {
    // 第一版暫定圖：臉外圈凸出被描邊的輪廓，兩頰各約 35 列直接是淺色邊。
    // measureStrokeWidths 量的是眾數，缺一段寬度幾乎不變（8.322 → 8.315），看不到。
    name: 'SP-6.4 左側頭部一段沒有描邊（描邊色換成髮色）',
    expect: 'SP-6.4/描邊缺口',
    apply: (s) => {
      for (let c = 0; c < CELL_COUNT; c++) {
        for (let y = Math.round(0.3 * S); y < Math.round(0.4 * S); y++) {
          for (let x = 0; x < S / 2; x++) {
            const o = ((Math.floor(c / 3) * S + y) * SHEET + ((c % 3) * S + x)) * 4;
            const d = s.directions.data;
            if (d[o + 3] > 0 && Math.abs(d[o] - 0x6e) <= 12 && Math.abs(d[o + 1] - 0x76) <= 12 && Math.abs(d[o + 2] - 0x81) <= 12) {
              d.set([0x9f, 0xb4, 0xcc], o);
            }
          }
        }
      }
    },
  },
  {
    // SP-7.4 的眨眼檢查只疊 master：master 的虹膜在眼心，修補塊上半被砍掉也蓋得住它；
    // 往上看（虹膜上移 8px）的那三格才露出來。
    name: 'SP-7.4 全閉眼修補塊上半缺一截（只有往上看時露出虹膜）',
    expect: 'SP-7.4/眨眼漏線',
    apply: (s) => {
      for (let y = 0; y < Math.round(0.38 * S) - 12; y++) {
        for (let x = 0; x < S; x++) {
          const o = ((Math.floor(6 / 3) * S + y) * SHEET + ((6 % 3) * S + x)) * 4;
          s.reactions.data[o + 3] = 0;
        }
      }
    },
  },
  {
    // 修補塊比眼睛窄：沒蓋到的欄 cut = −1，若不補會整欄掉出檢查範圍。
    name: 'SP-7.4 半閉眼修補塊太窄（往右看的虹膜上半露在旁邊）',
    expect: 'SP-7.4/眨眼漏線',
    apply: (s) => {
      for (let y = 0; y < S; y++) {
        for (let x = Math.round(0.41 * S) + 14; x < S / 2; x++) {
          const o = ((Math.floor(7 / 3) * S + y) * SHEET + ((7 % 3) * S + x)) * 4;
          s.reactions.data[o + 3] = 0;
        }
      }
    },
  },

  {
    // 2026-09-28 變異測試指出 SP-2.14 的兩個 id 在本檔一次都沒出現 ——
    // 也就是「合成基準改回 1-bit」這種最根本的退化，沒有任何斷言會發現。
    name: 'SP-2.14 整張 1-bit 硬邊（合成基準退回舊預設）',
    expect: 'SP-2.14/1-bit硬邊',
    sheets: () => buildSheets({ alphaRampPx: 0 }),
  },

  {
    // 自我廢除防護的紅方向：半透明但離視窗超過 3×下限（羽化帶蓋不到的距離）
    // 仍必須硬紅 —— 沒有這條，「把整個違規畫成 a=200」就能穿過產權檢查。
    // ⚠️ 這條第一次寫的時候插錯陣列（放進 NON_MUTANTS），forbid 是 undefined
    //    使它**恆過** —— 顯示 ok 而什麼都沒驗。expect 的案例只能住在 mutants。
    name: '半透明像素離視窗超過羽化帶仍須觸發視窗產權',
    expect: 'SP-7.4/視窗產權',
    apply: (s) => {
      // cell 4 的產權是 M（無 K），(30,30) 離 M 窗遠超過 6px
      const o = ((Math.floor(4 / 3) * S + 30) * SHEET + ((4 % 3) * S + 30)) * 4;
      s.reactions.data[o] = 255;
      s.reactions.data[o + 3] = 120;
    },
  },
];


/**
 * 把兩個閉眼格（6 / 7）的修補塊邊緣羽化成 SP-2.14 要求的樣子：
 * 沿輪廓由外而內做 2px 的 alpha 梯度，模擬任何一般繪圖軟體的抗鋸齒輸出。
 * 這是**合規**的畫稿，不得被任何檢查判紅。
 */
function featherBlinkEdges(s) {
  const sheet = s.reactions;
  for (const cell of [6, 7]) {
    const ox = (cell % 3) * S;
    const oy = Math.floor(cell / 3) * S;
    const alphaAt = (x, y) => sheet.data[((oy + y) * SHEET + (ox + x)) * 4 + 3];
    const snapshot = new Uint8Array(S * S);
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        snapshot[y * S + x] = alphaAt(x, y) !== 0 ? 1 : 0;
      }
    }
    // 距離輪廓 0 / 1 px 的不透明像素分別降到 ~35% / ~75% alpha。
    for (let y = 1; y < S - 1; y++) {
      for (let x = 1; x < S - 1; x++) {
        if (!snapshot[y * S + x]) {
          continue;
        }
        const n4 = [snapshot[(y - 1) * S + x], snapshot[(y + 1) * S + x], snapshot[y * S + (x - 1)], snapshot[y * S + (x + 1)]];
        const onEdge = n4.some((v) => !v);
        if (onEdge) {
          sheet.data[((oy + y) * SHEET + (ox + x)) * 4 + 3] = 90;
          continue;
        }
        const n8edge = [[-1, -1], [1, -1], [-1, 1], [1, 1], [-2, 0], [2, 0], [0, -2], [0, 2]].some(([dx, dy]) => {
          const nx = x + dx;
          const ny = y + dy;
          return nx >= 0 && ny >= 0 && nx < S && ny < S && !snapshot[ny * S + nx];
        });
        if (n8edge) {
          sheet.data[((oy + y) * SHEET + (ox + x)) * 4 + 3] = 192;
        }
      }
    }
  }
}


/**
 * 把 master frame 兩眼虹膜的**頂端** `frac` 比例塗成眼瞼色（動畫的常態畫法）。
 * 這是合規畫稿，不得讓任何硬失敗轉紅 —— 可見虹膜質心會因此下移，
 * 而那正是 SP-7.5 先前用來當「瞳心」的量。
 */
function occludeIrisTop(s, frac) {
  const IRIS = [0x6a, 0x4f, 0xd0];
  const LID = [0xe2, 0xc8, 0xb1]; // 膚色眼瞼
  const cell = 4;
  const ox = (cell % 3) * S;
  const oy = Math.floor(cell / 3) * S;
  const d = s.directions.data;
  const hit = [];
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const o = ((oy + y) * SHEET + (ox + x)) * 4;
      if (Math.abs(d[o] - IRIS[0]) <= 40 && Math.abs(d[o + 1] - IRIS[1]) <= 40 && Math.abs(d[o + 2] - IRIS[2]) <= 40) {
        hit.push([x, y]);
      }
    }
  }
  if (!hit.length) {
    return;
  }
  const ys = hit.map(([, y]) => y);
  const top = Math.min(...ys);
  const bot = Math.max(...ys);
  const cut = top + (bot - top + 1) * frac;
  for (const [x, y] of hit) {
    if (y < cut) {
      const o = ((oy + y) * SHEET + (ox + x)) * 4;
      d[o] = LID[0];
      d[o + 1] = LID[1];
      d[o + 2] = LID[2];
    }
  }
}


/**
 * 把「非下排」格子的虹膜頂端 frac 塗成眼瞼色 —— 也就是 master frame 自己就被遮著，
 * 而下排（看下）的虹膜從眼瞼下滑出來、可見面積**合法地變大**。這是動畫的常態畫法。
 */
function occludeExceptBottomRow(s, frac) {
  const IRIS = [0x6a, 0x4f, 0xd0];
  const LID = [0xe2, 0xc8, 0xb1];
  for (let cell = 0; cell < 6; cell++) {
    const ox = (cell % 3) * S;
    const oy = Math.floor(cell / 3) * S;
    const d = s.directions.data;
    const hit = [];
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const o = ((oy + y) * SHEET + (ox + x)) * 4;
        if (Math.abs(d[o] - IRIS[0]) <= 40 && Math.abs(d[o + 1] - IRIS[1]) <= 40 && Math.abs(d[o + 2] - IRIS[2]) <= 40) {
          hit.push([y, o]);
        }
      }
    }
    if (!hit.length) {
      continue;
    }
    const ys = hit.map(([y]) => y);
    const cut = Math.min(...ys) + (Math.max(...ys) - Math.min(...ys) + 1) * frac;
    for (const [y, o] of hit) {
      if (y < cut) {
        d[o] = LID[0];
        d[o + 1] = LID[1];
        d[o + 2] = LID[2];
      }
    }
  }
}


/**
 * 把剪影邊緣做成半透明（模擬 SP-2.14 要求的抗鋸齒），`premul` 時再做預乘。
 * 直通版是**合規**的，預乘版違反 SP-2.13。
 */
function antialiasEdge(s, premul) {
  const d = s.directions.data;
  for (let c = 0; c < CELL_COUNT; c++) {
    const ox = (c % 3) * S;
    const oy = Math.floor(c / 3) * S;
    for (let y = 1; y < S - 1; y++) {
      for (let x = 1; x < S - 1; x++) {
        const o = ((oy + y) * SHEET + (ox + x)) * 4;
        if (d[o + 3] !== 255) {
          continue;
        }
        const edge = [[-1, 0], [1, 0], [0, -1], [0, 1]].some(([dx, dy]) => d[((oy + y + dy) * SHEET + (ox + x + dx)) * 4 + 3] === 0);
        if (edge) {
          d[o + 3] = 128;
        }
      }
    }
  }
  if (premul) {
    for (let i = 0; i < d.length; i += 4) {
      const a = d[i + 3];
      if (a > 0 && a < 255) {
        d[i] = Math.round(d[i] * a / 255);
        d[i + 1] = Math.round(d[i + 1] * a / 255);
        d[i + 2] = Math.round(d[i + 2] * a / 255);
      }
    }
  }
}

/** 不該紅的情形。合規的畫稿被硬失敗，跟漏放一樣嚴重 —— 它會讓人把檢查關掉。 */
const NON_MUTANTS = [  {
    // ⚠️ **合法的同亮度衣物貼著輪廓時，環狀 flood 會灌進整件衣物。**
    // `#7c7c7c` 的相對亮度是 0.2016，落在描邊帶 [0.15, 0.27] **也**落在 SP-6.2 的
    // 合法填色範圍 [0.047, 0.61] 內 —— 不會觸發任何亮度告警。
    // 實測：九格的描邊寬度由 8.525 跳到 **17.132**，九條硬失敗，
    // 而畫師收到的訊息是「你的 8px 描邊量到 17px」，完全沒有線索指向真正的原因。
    // 修法是讓描邊色成為 manifest 的宣告值（`stroke.colour`），亮度帶保留為第一道篩。
    name: '合法的同亮度衣物（#7c7c7c）貼著輪廓不得讓描邊量爆掉',
    forbid: 'SP-7.7/描邊寬度',
    sheets: () => buildSheets({ inBandGarment: true, alphaRampPx: 2 }),
  },
  {
    name: 'SP-2.14 要求的抗鋸齒邊緣不得影響描邊量測',
    forbid: 'SP-7.7/描邊寬度',
    sheets: () => buildSheets({ alphaRampPx: 2 }),
  },
  {
    name: '內描邊畫法（同一條真實厚度的另一種合法畫法）不得紅',
    forbid: 'SP-7.7/描邊寬度',
    sheets: () => buildSheets({ strokeInside: true }),
  },
  {
    // 手繪 lineart-over-fill 的常態（日文「はみ出し」）。
    name: '填色溢出線稿 1px（手繪常態）不得讓描邊量成 NaN',
    forbid: 'SP-7.7/描邊',
    sheets: () => buildSheets({ fillBleedPx: 1, alphaRampPx: 2 }),
  },
  {
    // ⚠️ 直通 alpha 的抗鋸齒邊緣是 **SP-2.14 強制要求**的，不得被預乘偵測誤殺。
    // 實測分離度：直通 0.0% vs 預乘 100.0%，門檻 0.98。
    name: 'SP-2.14 的抗鋸齒邊緣（直通 alpha）不得被判成預乘',
    forbid: 'SP-7.1/預乘alpha',
    apply: (s) => antialiasEdge(s, false),
  },

  {
    // ⚠️ 遮罩大小比率的**前提是錯的**。程式註解原本寫「可見面積只會被眼瞼遮掉（變小），
    // 沒有任何合法的理由讓它比 master frame 變大」—— 那在 master frame 的虹膜
    // 本身就被上眼瞼遮著時不成立，而那是動畫的常態。往下看時虹膜從眼瞼下滑出來，
    // 可見面積**合法地變大**：複審實測整個下排 1.35 對上限 1.25，全部硬失敗。
    //
    // 更關鍵的是這與防偽造**耦合**，一個數字做不到兩件事：
    //   要擋住污染攻擊 → 上限必須 < 1.20
    //   往下看的合法成長 → 1.35（本機模擬 30% 遮擋時是 1.45）
    // 所以比率降為 warn，硬失敗改由形狀（眼窗雜塊 / 虹膜不成形）承接。
    name: '往下看時虹膜從眼瞼下滑出、面積合法變大，不得硬失敗',
    forbid: 'SP-7.3/眼窗雜塊',
    apply: (s) => occludeExceptBottomRow(s, 0.3),
  },
  {
    name: '同上，也不得被判成虹膜不成形',
    forbid: 'SP-7.3/虹膜不成形',
    apply: (s) => occludeExceptBottomRow(s, 0.3),
  },
  {
    // ⚠️ **這是複審 anchors 面向的兩個 blocker。**
    // SP-2.4 把眼線定義為「左右**瞳心**連線」，而動畫畫法裡上眼瞼一定蓋住虹膜頂端，
    // 於是可見虹膜的質心系統性低於瞳心。把瞳心畫在正好 0.380、上眼瞼切掉約 30%
    // 虹膜高的畫稿，實測質心偏離 0.0201·S＝**容差的 5.0 倍**，八個變體無一例外。
    // 遮擋深度是畫風選擇不是合規屬性，沒有固定偏移可校正。
    // 這裡把上眼瞼壓下來遮住虹膜頂端三成，斷言瞳距與對稱性**不因此轉紅**。
    name: 'SP-2.4 上眼瞼遮住虹膜頂端（動畫的常態畫法）不得誤紅',
    forbid: 'SP-7.5/瞳距',
    apply: (s) => occludeIrisTop(s, 0.3),
  },
  {
    name: '上眼瞼遮擋不得被誤判成兩眼不等高',
    forbid: 'SP-7.5/兩眼不等高',
    apply: (s) => occludeIrisTop(s, 0.3),
  },
  {
    // ⚠️ **這一條是 2026-09-22 複審的第二個 blocker。**
    // 先前的門檻是「修補塊輪廓內 90% 的像素恰為 alpha=255」，而 SP-2.14 **強制**
    // 邊緣要有 ≥ 0.004·S 的 alpha 漸層、禁 1-bit 硬邊 —— 規格要求的東西正好讓它失敗。
    // 用本 repo 自己的眼瞼幾何實測：格 6 = 89.12%、格 7 = 84.27%，加上規格要求的
    // 羽化後是 86.79% / 78.86%，全部低於 0.9。格 7（SP-4.8 半閉眼）在眼窗 E 容得下的
    // 全部尺寸掃描中一律落在 79–90%：**不存在同時滿足 SP-4.8 與那條門檻的交付**。
    //
    // 基線曾經全綠，只因為合成器的 `ellipse()` 用布林判定寫 a=255 ——
    // 也就是 SP-2.14 禁止的 1-bit 硬邊。閘門是對著一張規格自己會退的圖校準的。
    //
    // 這裡把兩個閉眼格的邊緣羽化成規格要求的樣子，斷言它**不會**紅。
    name: 'SP-2.14 要求的 alpha 漸層（羽化的眼瞼邊緣）不得誤紅',
    forbid: 'SP-7.4/眨眼半透明',
    apply: (s) => featherBlinkEdges(s),
  },
  {
    name: 'SP-2.14 要求的 alpha 漸層不得被誤判成「虹膜透出來」',
    forbid: 'SP-7.4/眨眼不透明',
    apply: (s) => featherBlinkEdges(s),
  },
  {
    name: 'SP-2.3 允許的呆毛（頂到 0.048·S）不得誤紅',
    forbid: 'SP-7.5/頭頂',
    apply: (s) => {
      for (let c = 0; c < CELL_COUNT; c++) {
        for (let y = Math.round(0.048 * S); y < Math.round(0.082 * S); y++) {
          for (let x = 250; x < 262; x++) {
            put(s.directions, c, x, y, [0x9f, 0xb4, 0xcc, 255]);
          }
        }
      }
    },
  },
  {
    // SP-2.14 對 overlay 一樣強制羽化，而羽化帶必然溢出視窗邊界。
    // 4px 羽化（電池 C 列，合規）先前在兩條 limit:0 上硬紅（溢 13/22 px）——
    // 規格要求羽化、不設上限，檢查卻要求 0 個出界像素，三者不可同時成立。
    // 現在完全不透明的出界仍硬紅；半透明允許在「該格量到的羽化寬度」內，
    // 上限夾 3×下限（自我廢除防護：整片半透明的缺陷會抬高量到的羽化）。
    name: 'SP-2.14 合規的 4px 羽化不得觸發視窗產權',
    forbid: 'SP-7.4/視窗產權',
    sheets: () => buildSheets({ alphaRampPx: 4 }),
  },
  {
    name: 'SP-2.14 合規的 4px 羽化不得觸發皮膚遮罩',
    forbid: 'SP-6.6/皮膚遮罩',
    sheets: () => buildSheets({ alphaRampPx: 4 }),
  },
  {
    // SP-6.4 規範的是亮度帶（0.18–0.24），#7c7c7c（L=0.2016）完全合規。
    // 未宣告 stroke.colour 時參考色改為自素材取樣 —— 硬編 #6E7681 曾讓這張圖
    // 九格全 NaN 硬紅，訊息還把成因謊報成「亮度帶內沒有像素」。
    name: '亮度帶內的替代描邊色 #7c7c7c（未宣告 stroke.colour）不得量不到',
    forbid: 'SP-7.7/描邊',
    sheets: () => buildSheets({ strokeColour: '#7c7c7c' }),
  },
  {
    name: '角色內部貼著邊緣的亮度帶內色不得拉高描邊量測',
    forbid: 'SP-7.7/描邊寬度',
    apply: (s) => {
      for (let c = 0; c < CELL_COUNT; c++) {
        for (let y = 100; y < 300; y++) {
          const dy = (y + 0.5 - 174.08) / 133.12;
          if (Math.abs(dy) >= 1) {
            continue;
          }
          const hw = 102.4 * Math.sqrt(1 - dy * dy);
          for (const side of [-1, 1]) {
            for (let k = 0; k < 4; k++) {
              put(s.directions, c, Math.round(256 + side * (hw - 13 - k)), y, [0x7a, 0x82, 0x90, 255]);
            }
          }
        }
      }
    },
  },
];

for (const m of mutants) {
  const sheets = m.sheets ? m.sheets() : clone(base);
  if (m.apply) {
    m.apply(sheets);
  }
  const got = ids(runAll(sheets, manifest));
  ok(m.name, got.includes(m.expect), `實際紅的是 [${got.join(', ') || '（全綠 —— 這條檢查無效）'}]`);
}

for (const m of NON_MUTANTS) {
  // 與 MUTANTS 同形：`sheets()` 讓案例直接用 buildSheets 的選項造真實畫稿的性質
  // （抗鋸齒、內描邊、填色溢出、同亮度衣物），那些用事後改像素做不出來。
  const sheets = m.sheets ? m.sheets() : clone(base);
  if (m.apply) {
    m.apply(sheets);
  }
  const got = ids(runAll(sheets, manifest));
  ok(`（不得誤紅）${m.name}`, !got.includes(m.forbid), `卻紅了 [${got.join(', ')}]`);
}

// ===========================================================================
console.log('\n[3e] 眨眼核心只算成塊的虹膜色；faceMask: "hull"（2026-10-05）');
// ---------------------------------------------------------------------------
{
  const IRIS = C.hexToRgb(manifest.colours.iris);
  const at6 = (x, y) => ((Math.floor(6 / 3) * S + y) * SHEET + ((6 % 3) * S + x)) * 4;
  const cx = Math.round(0.41 * S);
  const cy = Math.round(0.38 * S);
  // 細線：閉眼弧線的抗鋸齒邊緣在棕眼角色上會讀成虹膜色 —— 2px 寬，不得紅
  const thin = clone(base);
  for (let x = cx - 18; x <= cx + 18; x++) {
    for (const y of [cy, cy + 1]) {
      thin.reactions.data.set([...IRIS, 255], at6(x, y));
    }
  }
  const gotThin = ids(runAll(thin, manifest));
  ok('閉眼格上 2px 寬的虹膜色線不得紅 SP-7.4/眨眼不透明', !gotThin.includes('SP-7.4/眨眼不透明'), `卻紅了 [${gotThin.join(', ')}]`);
  // 成塊：把眼珠畫在閉眼格上 —— 必須紅
  const disc = clone(base);
  for (let y = cy - 6; y <= cy + 6; y++) {
    for (let x = cx - 6; x <= cx + 6; x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= 36) {
        disc.reactions.data.set([...IRIS, 255], at6(x, y));
      }
    }
  }
  const gotDisc = ids(runAll(disc, manifest));
  ok('閉眼格上不透明的虹膜色圓盤（半徑 6）必須紅 SP-7.4/眨眼不透明', gotDisc.includes('SP-7.4/眨眼不透明'), `實得 [${gotDisc.join(', ')}]`);

  // faceMask: "hull" —— 基準不得紅；覆蓋層畫到斗篷上仍必須紅 SP-6.6
  const hullManifest = buildManifest({ faceMask: 'hull' });
  const gotHullBase = ids(runAll(clone(base), hullManifest));
  ok('faceMask: "hull" 下合成基準不得有任何 error', gotHullBase.length === 0, `卻紅了 [${gotHullBase.join(', ')}]`);
  const onCape = clone(base);
  put(onCape.reactions, 1, 150, 400, [0, 0, 16, 255]);
  const gotCape = ids(runAll(onCape, hullManifest));
  ok('faceMask: "hull" 下覆蓋層畫到斗篷上仍必須紅 SP-6.6/皮膚遮罩', gotCape.includes('SP-6.6/皮膚遮罩'), `實得 [${gotCape.join(', ')}]`);
}

// ===========================================================================
console.log('\n[3d] SP-0.10 最小模式（只動嘴＋眨眼）');
// ---------------------------------------------------------------------------
{
  // 九個方向格同一張臉、反應格只有嘴（4、5）與閉眼（6）。
  const min = clone(base);
  const at = (c) => ({ ox: (c % 3) * S, oy: Math.floor(c / 3) * S });
  const { ox: mx, oy: my } = at(4);
  for (let c = 0; c < CELL_COUNT; c++) {
    const { ox, oy } = at(c);
    for (let y = 0; y < S; y++) {
      const src = ((my + y) * SHEET + mx) * 4;
      min.directions.data.copyWithin(((oy + y) * SHEET + ox) * 4, src, src + S * 4);
    }
  }
  for (const c of [0, 1, 2, 3, 7, 8]) {
    const { ox, oy } = at(c);
    for (let y = 0; y < S; y++) {
      min.reactions.data.fill(0, ((oy + y) * SHEET + ox) * 4, ((oy + y) * SHEET + ox + S) * 4);
    }
  }
  const empty = [0, 1, 2, 3, 7, 8].map((cell) => ({ sheet: 'reactions', cell }));
  const minManifest = buildManifest({ features: { gaze: false, expressions: false }, intentionally_empty: empty });
  const gotMin = ids(runAll(min, minManifest));
  ok('最小模式（宣告 features 與留空格）不得有任何 error', gotMin.length === 0, `卻紅了 [${gotMin.join(', ')}]`);
  // 反方向：同一組圖不宣告 features，必須紅 —— 證明放行的是宣告，不是檢查失效。
  const gotFull = ids(runAll(min, buildManifest({ intentionally_empty: empty })));
  ok('同一組圖不宣告 features.gaze = false 必須紅 SP-7.1/重複格', gotFull.includes('SP-7.1/重複格'), `實得 [${gotFull.join(', ')}]`);
  ok('同一組圖不宣告 features.gaze = false 必須紅 SP-7.3（視線綁定）', gotFull.some((x) => x.startsWith('SP-7.3/')), `實得 [${gotFull.join(', ')}]`);
}

// ===========================================================================
console.log('\n[3c] SP-2.15 色彩擴張（warn 級）');
// ---------------------------------------------------------------------------
{
  // fixture 沒做色彩擴張：透明像素全是 (0,0,0,0)。兩個方向：沒做必須記、做了不得記。
  const before = C.checkAlphaBleed(base, manifest).filter((f) => f.sheet === 'directions');
  ok('未做色彩擴張的 directions 九格都要記 SP-2.15/未做色彩擴張', before.length === CELL_COUNT, `實得 ${before.length} 筆`);
  const bled = clone(base);
  for (const sheet of [bled.directions, bled.reactions]) {
    for (let c = 0; c < CELL_COUNT; c++) {
      const ox = (c % 3) * S;
      const oy = Math.floor(c / 3) * S;
      const at = (x, y) => ((oy + y) * SHEET + (ox + x)) * 4;
      const src = sheet === bled.directions ? base.directions.data : base.reactions.data;
      for (let y = 0; y < S; y++) {
        for (let x = 0; x < S; x++) {
          if (src[at(x, y) + 3] !== 0) {
            continue;
          }
          let best = -1;
          let bd = 65;
          for (let dy = -8; dy <= 8; dy++) {
            for (let dx = -8; dx <= 8; dx++) {
              const xx = x + dx;
              const yy = y + dy;
              const dd = dx * dx + dy * dy;
              if (dd < bd && xx >= 0 && yy >= 0 && xx < S && yy < S && src[at(xx, yy) + 3] >= 128) {
                bd = dd;
                best = at(xx, yy);
              }
            }
          }
          if (best >= 0) {
            sheet.data.set(src.subarray(best, best + 3), at(x, y));
          }
        }
      }
    }
  }
  const after = C.checkAlphaBleed(bled, manifest);
  ok('做了色彩擴張之後不得記 SP-2.15', after.length === 0, after.map((f) => `${f.sheet}#${f.cell} ${f.measured.toFixed(3)}`).join(' '));
}

// ===========================================================================
console.log('\n[3b] SP-2.14 的 warn 級（runAll 只回 error，warn 要另外釘）');
// ---------------------------------------------------------------------------
{
  // 兩個方向都要有：h=1 必須 warn；h=2（規格下限的可繪製值）不得有任何 SP-2.14 輸出。
  // 門檻的單位錯誤（比值 2 被當成像素 2，執法下限實為 1.5px）就是因為
  // 沒有這一段而活了下來。
  const warn1 = C.checkFormatAndHygiene(buildSheets({ alphaRampPx: 1 }), manifest)
    .filter((f) => f.id === 'SP-2.14/漸層過窄');
  ok('h=1 的過渡寬度必須被記為 SP-2.14/漸層過窄', warn1.length === CELL_COUNT * 2,
    `實得 ${warn1.length} 筆（應為 18）`);
  ok('h=1 記到的 implied 過渡寬度落在 0.8–1.2px', warn1.every((f) => f.measured > 0.8 && f.measured < 1.2),
    warn1.map((f) => f.measured.toFixed(2)).join(','));
  const at2All = C.checkFormatAndHygiene(buildSheets({ alphaRampPx: 2 }), manifest);
  const at2 = at2All.filter((f) => f.id.startsWith('SP-2.14') && f.id !== 'SP-2.14/斜邊漸層過窄');
  ok('h=2（合規下限）的軸向量測不得有任何 SP-2.14 輸出（含 warn）', at2.length === 0,
    at2.map((f) => `${f.sheet}#${f.cell} ${f.measured?.toFixed(3)}`).join(' '));
  // ⚠️ fixture 的斜坡是 L1 距離（4-鄰接 BFS）做的：軸向 2px，45° 只剩 h/√2 且呈階梯狀。
  // 一階矩除以「邊界像素數」把它讀成合規（PR #8 複審）；斜邊的餘面積量測必須看得到。
  // 這條同時釘住 fixture 的已知限制 —— 哪天 fixture 改成歐氏斜坡，這條會紅，提醒改記錄。
  const diag2 = at2All.filter((f) => f.id === 'SP-2.14/斜邊漸層過窄' && f.sheet === 'directions');
  ok('fixture 的 L1 h=2 斜坡在 45° 必須被記為 SP-2.14/斜邊漸層過窄（九格）', diag2.length === CELL_COUNT,
    `實得 ${diag2.length} 筆`);
  ok('L1 h=2 的 45° 讀數 < 1.2px', diag2.every((f) => f.measured < 1.2), diag2.map((f) => f.measured.toFixed(2)).join(','));
  // 反方向：理想的歐氏斜坡（h = 2.5）在任何方向都不得 warn。
  {
    const disc = (buf, cell, r, h) => {
      for (let y = 0; y < S; y++) {
        for (let x = 0; x < S; x++) {
          const d = Math.hypot(x + 0.5 - S / 2, y + 0.5 - S / 2);
          const a = Math.min(1, Math.max(0, 0.5 + (r - d) / h));
          if (a > 0) {
            put(buf, cell, x, y, [0x40, 0x50, 0x80, Math.round(255 * a)]);
          }
        }
      }
    };
    const eu = {
      directions: { width: SHEET, height: SHEET, data: new Uint8Array(SHEET * SHEET * 4) },
      reactions: { width: SHEET, height: SHEET, data: new Uint8Array(SHEET * SHEET * 4) },
    };
    for (let c = 0; c < CELL_COUNT; c++) {
      disc(eu.directions, c, 150, 2.5);
      disc(eu.reactions, c, 40, 2.5);
    }
    const euDiag = C.checkFormatAndHygiene(eu, manifest).filter((f) => f.id === 'SP-2.14/斜邊漸層過窄');
    ok('理想歐氏斜坡 h=2.5 不得被記為斜邊漸層過窄', euDiag.length === 0,
      euDiag.map((f) => `${f.sheet}#${f.cell} ${f.measured.toFixed(2)}`).join(' '));
  }

  // ⚠️ 上面兩條在「門檻寫錯單位」（執法下限實為 1.5px）的舊版下**也都會過**
  // —— 整數羽化畫不出落在 1.5 與 2 之間的過渡寬度。
  // 這裡手工構造一張：把 h=2 的格每 4 個半透明像素殺掉 1 個
  // （一階矩 × 3/4，perimeter 不動）→ implied 過渡寬度 ≈ 1.5px。
  // （原本是每 3 殺 1 —— 那是對「計數比值法」校準的；換成矩法後比例跟著換。）
  // 過鬆的門檻對它視而不見；正確門檻（< 2 − 容差）必須 warn。
  const midSheets = clone(base);
  {
    const d = midSheets.directions;
    let k = 0;
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const o = (y * SHEET + x) * 4;
        const a = d.data[o + 3];
        if (a > 0 && a < 255 && k++ % 4 === 0) {
          d.data[o + 3] = a >= 128 ? 255 : 0;
        }
      }
    }
  }
  const mid = C.checkFormatAndHygiene(midSheets, manifest)
    .filter((f) => f.id === 'SP-2.14/漸層過窄' && f.sheet === 'directions' && f.cell === 0);
  ok('過渡寬度 1.5px（合規下限的 75%）必須 warn —— 這是單位錯誤唯一的判別點', mid.length === 1,
    `實得 ${mid.length} 筆`);
  if (mid.length === 1) {
    ok('1.5px 案例記到的 implied 過渡寬度落在 1.4–1.6px', mid[0].measured > 1.4 && mid[0].measured < 1.6,
      mid[0].measured.toFixed(3));
  }

  // SP-6.5「寬度一致」的跨格統計（warn 級）。兩個方向：
  // 單格加寬 1.8px（每格獨立檢查抓不到 —— 仍在 ±tol 內）必須被 spread 記下；基準不得誤記。
  const spreadWarn = C.checkLuminanceAndStroke(buildSheets({ perCellStrokePx: { 5: 10.0 } }).directions, manifest)
    .filter((f) => f.id === 'SP-7.7/描邊不一致');
  ok('單格 10px（其餘 8.192px）必須觸發 SP-7.7/描邊不一致', spreadWarn.length === 1,
    `實得 ${spreadWarn.length} 筆`);
  const spreadBase = C.checkLuminanceAndStroke(clone(base).directions, manifest)
    .filter((f) => f.id === 'SP-7.7/描邊不一致');
  ok('基準九格同寬不得觸發描邊不一致', spreadBase.length === 0, `卻有 ${spreadBase.length} 筆`);
}

// ===========================================================================
console.log('\n[3f] ownershipMask 只有一份（#33）');
// ---------------------------------------------------------------------------
// ⚠️ `check-sprite-sheets.mjs` 曾經「因為 `spriteChecks` 的 `ownershipMask` 沒 export，
// 就用同一組規則重建一份」。兩份規則的後果不是「程式碼比較醜」，是**產權檢查與洋紅
// diff 圖會各說各話** —— 報表（spriteChecks 那份）說格 1 越界，而給畫師看的那張圖
// （重建那份）上面乾淨，或者反過來。改一份忘一份就會變成這樣。
//
// 下面的黃金摘要**是用被刪掉的那一份算出來的**（19fbf2f 的 [3f] 節逐位元證明過兩份等價，
// 摘要在那之後才凍結）。所以它們釘住的不是「現在這份自己算的結果」，
// 而是「收斂之後的行為仍等於收斂之前的兩份」。
//
// 幾何故意寫成字面值而不是 `buildManifest()`：黃金摘要要能永久有效，
// 不能隨 fixture 的視窗座標一起漂。
{
  const toolsDir = path.join(ROOT, 'tools');
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      return e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(full)) : [full];
    });
  const sources = walk(toolsDir).filter((f) => /\.(mjs|js|cjs|ts|sh)$/.test(f));
  // ⚠️ needle 要在執行期拼起來，不可寫成字面值 —— 連註解裡也不行。
  // #33 的驗收手法是在 `tools/` 底下 grep「function 」接函式名的那串字、要求只有一筆；
  // 本檔（或本註解）若把那串字原樣寫出來，自己就會變成第二筆，
  // 讓驗收指令與這條斷言雙雙對著一個不存在的重複報警。
  const DEF = ['function', 'ownershipMask'].join(' ');
  // ⚠️ 數的是**行**而不是檔。只數檔的話，第二份實作如果就放在 `lib/spriteChecks.mjs`
  // 自己裡面（換個名字就行，needle 是前綴比對），命中檔數仍是 1 且仍指向這個檔，
  // 這條就綠著放行 —— 而 AC-1 那條 grep 會回兩筆。實測過：同檔補一份就是這個結果。
  const defs = sources.flatMap((f) => {
    const rel = path.relative(ROOT, f);
    return fs
      .readFileSync(f, 'utf8')
      .split('\n')
      .flatMap((line, i) => (line.includes(DEF) ? [`${rel}:${i + 1}`] : []));
  });
  ok('tools/ 底下只有一份 ownershipMask 實作（逐行計數，同檔第二份也要抓到）',
    defs.length === 1 && defs[0].startsWith('tools/lib/spriteChecks.mjs:'),
    defs.join(', ') || '一份都沒有');
  const cliSrc = fs.readFileSync(path.join(ROOT, 'tools/check-sprite-sheets.mjs'), 'utf8');
  ok('check-sprite-sheets.mjs 匯入它而不是自己重建一份',
    /^\s*ownershipMask,$/m.test(cliSrc) && /from '\.\/lib\/spriteChecks\.mjs'/.test(cliSrc) && !/ownershipMaskFor/.test(cliSrc));
  ok('ownershipMask 保持 export（沒 export 就是上一次重建的起因）',
    fs.readFileSync(path.join(ROOT, 'tools/lib/spriteChecks.mjs'), 'utf8').includes(`export ${DEF}(`));

  const SUBSETS = [];
  for (let bits = 0; bits < 16; bits++) {
    SUBSETS.push(['E', 'B', 'M', 'K'].filter((_, i) => bits & (1 << i)).join(''));
  }
  // 大小寫、順序、重複與不認識的字母 —— `includes` 的語意要一起釘住。
  const OWNERSHIP_CODES = [...SUBSETS, 'KMBE', 'ebmk', 'X', 'EEE', 'E B M'];
  const WIN = {
    E: { x0: 0.28, x1: 0.72, y0: 0.33, y1: 0.445 },
    B: { x0: 0.28, x1: 0.72, y0: 0.255, y1: 0.33 },
    M: { x0: 0.395, x1: 0.605, y0: 0.475, y1: 0.585 },
  };
  const geom = (cellPx, windows, silhouetteBox) => ({ sheet: { cellPx }, windows, margins: { silhouetteBox } });
  // 這八組不是隨手挑的：被刪掉那份與留下那份的差異，驗證時實測只有「視窗被推出格外」
  // 那一組抓得到（把 `add()` 的邊界夾取拿掉，實交付與合成 manifest 全綠）。
  // 只掃現有 manifest 的九格證不出等價，所以刁難的幾何要留著。
  const GOLDEN = [
    ['實交付比例（cellPx 64）', geom(64, WIN, [0.04, 0.96]), 'fc37bbe41f8ff34ba4854341fa76e1fdf3aba2bbf9ee6189ac8d06c57f6ca81d'],
    ['安全框＝整格（K 吃到邊界像素）', geom(64, WIN, [0, 1]), '622019fcc33e47e66fb8936f2bb523e20cf6a645ab773232fade945802fd689f'],
    ['安全框小於視窗（E/B/M 凸出框外）', geom(64, WIN, [0.3, 0.5]), '76d7e296e855f1ebe80b767e6b206913cb77d3b3707b10c20230973867353fc0'],
    ['視窗被推出格外（需要夾取）', geom(64, { E: { x0: -0.1, x1: 0.3, y0: -0.2, y1: 0.2 }, B: { x0: 0.8, x1: 1.4, y0: 0.1, y1: 0.3 }, M: WIN.M }, [0.04, 0.96]), '2380413bb04c5555707feed346af02942c5d93defbb9740dc444ce57a145e8cc'],
    ['零面積視窗（x0 === x1）', geom(64, { E: { x0: 0.5, x1: 0.5, y0: 0.4, y1: 0.4 }, B: WIN.B, M: WIN.M }, [0.04, 0.96]), 'be572b2f89d66a80bca1829162ac8b9f2d8cd238e13ee38ce5c3db381ef541b6'],
    ['視窗互相重疊（SP-2.11 被違反）', geom(64, { E: { x0: 0.2, x1: 0.8, y0: 0.2, y1: 0.6 }, B: { x0: 0.3, x1: 0.7, y0: 0.25, y1: 0.5 }, M: { x0: 0.4, x1: 0.6, y0: 0.3, y1: 0.55 } }, [0.04, 0.96]), '0451c00fefa6883578d623d8d51ba4bdf5f4510480d4cc3430fd45921bf382de'],
    ['奇數 cellPx 65（四捨五入的邊界）', geom(65, WIN, [0.04, 0.96]), 'e6f723eb03ab4978b987b9a5b4b35f4faac6bb4275e64c5b17544630da319171'],
    ['極小 cellPx 7（視窗塌成一兩個像素）', geom(7, WIN, [0.04, 0.96]), '8b975bee0c7b0e6b7c36b171573451432f4d809558dc4019958782b06afe0b45'],
  ];
  const stale = [];
  for (const [label, g, want] of GOLDEN) {
    const h = crypto.createHash('sha256');
    for (const code of OWNERSHIP_CODES) {
      h.update(code).update(Buffer.from(C.ownershipMask(code, g)));
    }
    const got = h.digest('hex');
    if (got !== want) {
      stale.push(`${label}: ${got.slice(0, 12)} ≠ ${want.slice(0, 12)}`);
    }
  }
  ok(`${OWNERSHIP_CODES.length} 個產權碼 × ${GOLDEN.length} 組幾何的遮罩等於收斂前的黃金摘要`,
    stale.length === 0, stale.join(' | '));

  // 黃金摘要擋得住「行為變了」，擋不住「兩份一起錯」—— 規則本身也要有語意斷言。
  // 餵的是實交付 manifest（AC-2 逐字要求的那一組）與合成 manifest 的真實九格。
  const deliveredPath = path.join(ROOT, 'src/img/sprite/sprite-manifest.json');
  const delivered = fs.existsSync(deliveredPath) ? JSON.parse(fs.readFileSync(deliveredPath, 'utf8')) : null;
  // manifest 未交付時（SP-7.14 的關閘狀態）不能把斷言數掉下來 —— MIN_SELFTEST 是**下限**，
  // 「素材還沒進版控」不該長得像「測試被刪了」。改拿合成 manifest 頂上並在名稱說清楚。
  const CASES = [
    [delivered ? '實交付 manifest' : '實交付 manifest 未交付，改用合成 manifest', delivered ?? buildManifest()],
    ['合成 manifest', buildManifest()],
    // 刻意違規的 fixture：遮罩只看 manifest 不看像素，所以「違規」要從 manifest 這一側給
    // ——九格換成會讓現有 fixture 紅的產權碼組合（含空碼）。
    ['刻意違規的產權碼組合', buildManifest({ reactionOwnership: ['', 'E', 'K', 'EBMK', 'EB', 'BM', 'MK', 'EM', 'BK'] })],
  ];
  const bad = { win: [], k: [], mono: [], empty: [] };
  /** 已實量過的「manifest × 單一視窗碼」，用來證明下面那條斷言沒有空轉。 */
  const winMeasured = [];

  /**
   * 「單一視窗碼 E／B／M → 遮罩正好是那個視窗（夾取後的面積）」。
   *
   * ⚠️ **這條原本寫在九格的迴圈裡、條件是 `code === k`。** 於是它實際驗到幾個碼
   * 完全由測試資料決定：九格的 `reactionOwnership` 裡沒有單碼 `'B'`，B 窗就一次
   * 都沒被量過 —— 而實交付的九格是 `'BMK'` 這類組合碼，三個單碼**一個都不在裡面**，
   * 這條斷言在實交付那一組上整個空轉（#47 AC-1）。
   * 現在三個碼各自直接問一次，與 `reactionOwnership` 無關。
   *
   * `maskOf` 可替換是為了本節末那條反證：把 B 窗的遮罩做壞一處，這裡必須抓到。
   */
  const singleWindowMismatches = (maskOf, label, m) => {
    const { cellPx } = m.sheet;
    const clampedArea = (r) =>
      Math.max(0, Math.min(r.x1, cellPx) - Math.max(r.x0, 0)) * Math.max(0, Math.min(r.y1, cellPx) - Math.max(r.y0, 0));
    const mismatches = [];
    const measured = [];
    for (const k of ['E', 'B', 'M']) {
      const want = clampedArea(C.windowRect(m.windows[k], cellPx));
      const got = maskOf(k, m).reduce((n, v) => n + v, 0);
      measured.push(`${label}/${k}`);
      if (got !== want) {
        mismatches.push(`${label} 碼 ${JSON.stringify(k)}: ${got} ≠ ${want}`);
      }
    }
    return { mismatches, measured };
  };

  for (const [label, m] of CASES) {
    const { cellPx } = m.sheet;
    const rects = { E: C.windowRect(m.windows.E, cellPx), B: C.windowRect(m.windows.B, cellPx), M: C.windowRect(m.windows.M, cellPx) };

    const win = singleWindowMismatches(C.ownershipMask, label, m);
    bad.win.push(...win.mismatches);
    winMeasured.push(...win.measured);

    // SP-2.12 的 K ＝「安全框內、E ∪ B ∪ M 以外」。把 K 展成整個安全框的後果是
    // `'BMK'` 四格的產權悄悄包含眼窗 E —— SP-7.3 存在的理由會被毀掉，而 A–H 全綠。
    // 這條同樣**不綁九格**：理由與上面那條一模一樣（九格裡沒有單碼 `'K'` 就一次都不跑）。
    const kMask = C.ownershipMask('K', m);
    for (const k of ['E', 'B', 'M']) {
      const r = rects[k];
      for (let y = Math.max(0, r.y0); y < Math.min(cellPx, r.y1); y++) {
        for (let x = Math.max(0, r.x0); x < Math.min(cellPx, r.x1); x++) {
          if (kMask[y * cellPx + x]) {
            bad.k.push(`${label} 碼 "K"：${k} 視窗內的 (${x},${y}) 被 K 放行`);
          }
        }
      }
    }

    for (let c = 0; c < CELL_COUNT; c++) {
      const code = m.reactionOwnership[c];
      const mask = C.ownershipMask(code, m);
      const where = `${label} 格${c}（${JSON.stringify(code)}）`;
      // 加字母只能放寬不能收緊（遮罩是聯集）。這條**要**走九格：量的是實際交付的那些組合碼。
      for (const k of ['E', 'B', 'M', 'K']) {
        if (code.includes(k)) {
          continue;
        }
        const wider = C.ownershipMask(code + k, m);
        if (mask.some((v, i) => v && !wider[i])) {
          bad.mono.push(`${where} + ${k} 反而收緊了`);
        }
      }
    }
    const emptyMask = C.ownershipMask('', m);
    if (!emptyMask.every((v) => v === 0)) {
      bad.empty.push(`${label}: ${emptyMask.reduce((n, v) => n + v, 0)} 個像素被放行`);
    }
  }
  // 斷言裡一併釘住**實量次數**：條件被改回九格裡去（或任何一個碼被跳過）時這裡會紅，
  // 不會變成「全綠但什麼都沒量」。
  ok(`單一視窗碼的遮罩面積正好等於該視窗（E／B／M 三個碼 × ${CASES.length} 組 manifest 各實量一次）`,
    bad.win.length === 0 && winMeasured.length === 3 * CASES.length,
    bad.win.slice(0, 3).join(' | ') || `只實量了 ${winMeasured.length} 次：${winMeasured.join(', ')}`);

  // 反證：上面那條真的看得到「B 窗的遮罩不等於 B 窗」。
  // 做壞一處且只動 B —— 把 B 窗最上面那一列挖掉，面積少 `x1 - x0` 個像素。
  // 這是可能的最小偏差：連這個都抓不到，就等於整條斷言在量別的東西。
  const [mutantLabel, mutantManifest] = CASES[0];
  const brokenBMask = (code, m) => {
    const mask = C.ownershipMask(code, m);
    if (!code.includes('B')) {
      return mask;
    }
    const { cellPx } = m.sheet;
    const r = C.windowRect(m.windows.B, cellPx);
    const y = Math.max(0, r.y0);
    for (let x = Math.max(0, r.x0); x < Math.min(cellPx, r.x1); x++) {
      mask[y * cellPx + x] = 0;
    }
    return mask;
  };
  const caught = singleWindowMismatches(brokenBMask, `${mutantLabel}（B 窗做壞一列）`, mutantManifest);
  ok('刻意把 B 窗的遮罩做壞一列 → 上面那條轉紅，而且只紅 B（E／M 維持綠）',
    caught.mismatches.length === 1 && caught.mismatches[0].includes('"B"'),
    caught.mismatches.join(' | ') || '一條都沒抓到——那條斷言看不到 B 窗');

  ok('K 不含 E／B／M 任何一個像素（SP-2.12：安全框減三個視窗）', bad.k.length === 0, `${bad.k.length} 個像素，例如 ${bad.k[0] ?? '-'}`);
  ok('產權碼加一個字母只會放寬不會收緊', bad.mono.length === 0, bad.mono.slice(0, 3).join(' | '));
  // 空碼弄反（全放行）的話 SP-7.4 永不觸發，而那是黃金摘要與等價證明都看不出來的方向。
  ok('空產權碼 → 全不允許（不是全允許）', bad.empty.length === 0, bad.empty.join(' | '));
}

// ===========================================================================
console.log('\n[4] 驗收 (d)：行列顛倒 —— A/B/D 全綠而 C 必須紅');
// ---------------------------------------------------------------------------
{
  const gx = 12;
  const gy = 8;
  const transposed = buildSheets({
    // 格 (r,c) 拿到 (c,r) 的內容：身體相同、格 4 仍中性、九格兩兩相異，
    // 檢查 A / B / D 一條都不會紅 —— 但吉祥物看反方向。
    perCellGaze: Array.from({ length: 9 }, (_, i) => {
      const r = Math.floor(i / 3);
      const c = i % 3;
      return [(r - 1) * gx, (c - 1) * gy];
    }),
  });
  const errs = runAll(transposed, manifest);
  const got = ids(errs);
  ok('SP-7.3 抓到方向錯誤', got.some((id) => id.startsWith('SP-7.3/')), got.join(', '));
  ok('SP-7.1 維持綠（兩兩相異仍成立）', !got.some((id) => id.startsWith('SP-7.1/')), got.join(', '));
  ok('SP-7.2 維持綠（身體相同仍成立）', !got.some((id) => id.startsWith('SP-7.2/')), got.join(', '));
  ok('SP-7.4 維持綠（覆蓋層未動）', !got.some((id) => id.startsWith('SP-7.4/')), got.join(', '));
}

// ===========================================================================
console.log('\n[5] CLI 與退出碼分級（SP-7.11 / SP-7.14 / SP-7.15）');
// ---------------------------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-selftest-'));
const quiet = () => {};

function materialise(dir, sheets, patch = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const files = {};
  for (const name of ['directions', 'reactions']) {
    const buf = encodePng(SHEET, SHEET, sheets[name].data);
    fs.writeFileSync(path.join(dir, `${name}.png`), buf);
    files[name] = crypto.createHash('sha256').update(buf).digest('hex');
  }
  const m = { ...buildManifest(), sha256: files, ...patch };
  fs.writeFileSync(path.join(dir, 'sprite-manifest.json'), JSON.stringify(m, null, 2));
  return m;
}

{
  const empty = path.join(tmp, 'empty');
  fs.mkdirSync(empty, { recursive: true });
  const lines = [];
  const code = runCheck({ spriteDir: empty, outDir: path.join(tmp, 'out'), log: (s) => lines.push(s) });
  ok('驗收 (a) 未交付 → 印 sentinel 且 exit 0', code === 0 && lines.join('\n').includes(SENTINEL));
}
{
  const dir = path.join(tmp, 'green');
  materialise(dir, base);
  const code = runCheck({ spriteDir: dir, outDir: path.join(tmp, 'out-green'), log: quiet });
  ok('合規素材 → exit 0', code === 0);
  const produced = fs.readdirSync(path.join(tmp, 'out-green'));
  ok('SP-7.9 產出四張聯絡表（含 GIF）', produced.length === 4 && produced.some((f) => f.endsWith('.gif')), produced.join(', '));
}
{
  const dir = path.join(tmp, 'tampered');
  materialise(dir, base);
  const p = path.join(dir, 'directions.png');
  const buf = fs.readFileSync(p);
  buf[buf.length - 20] ^= 0x01; // 改一個位元組而不更新 manifest
  fs.writeFileSync(p, buf);
  const code = runCheck({ spriteDir: dir, outDir: path.join(tmp, 'out-t'), log: quiet });
  ok('驗收 (e) 換圖不更新 manifest → exit 1', code === 1);
}
{
  const dir = path.join(tmp, 'badformat');
  fs.mkdirSync(dir, { recursive: true });
  const bad = encodeNonConformingPng({ width: SHEET, height: SHEET, colourType: 2 });
  fs.writeFileSync(path.join(dir, 'directions.png'), bad);
  const good = encodePng(SHEET, SHEET, base.reactions.data);
  fs.writeFileSync(path.join(dir, 'reactions.png'), good);
  const m = {
    ...buildManifest(),
    sha256: {
      directions: crypto.createHash('sha256').update(bad).digest('hex'),
      reactions: crypto.createHash('sha256').update(good).digest('hex'),
    },
  };
  fs.writeFileSync(path.join(dir, 'sprite-manifest.json'), JSON.stringify(m));
  let code = 0;
  try {
    runCheck({ spriteDir: dir, outDir: path.join(tmp, 'out-b'), log: quiet });
  } catch (e) {
    code = e instanceof ToolError ? 2 : -1;
  }
  ok('驗收 (c) colour type 2 → ToolError（CLI 對應 exit 2）', code === 2);
}
{
  const dir = path.join(tmp, 'oversize');
  materialise(dir, base, { budget: { perSheetBytes: 1024, totalBytes: 2048 } });
  const code = runCheck({ spriteDir: dir, outDir: path.join(tmp, 'out-o'), log: quiet });
  ok('SP-7.8 體積超標 → exit 1', code === 1);
}
{
  const dir = path.join(tmp, 'badmanifest');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'sprite-manifest.json'), '{ not json');
  let code = 0;
  try {
    runCheck({ spriteDir: dir, outDir: path.join(tmp, 'out-m'), log: quiet });
  } catch (e) {
    code = e instanceof ToolError ? 2 : -1;
  }
  ok('manifest 壞掉 → ToolError（CLI 對應 exit 2）', code === 2);
}

// ---------------------------------------------------------------------------
// SP-7.5：單眼被側髮遮住時，瞳心幾何不可信 —— 但門檻要對。
//
// ⚠️ 門檻原本是 0.6，留下一條誤紅帶：實測用髮色從**外側**蓋住左眼，
// 可見比 0.80 與 0.65 都**硬失敗 SP-7.5/瞳距**（瞳孔幾何完全正確），
// 而 0.55 以下反而被 `單眼被遮` 的 warn 正確接手 ——
// 15–40% 的遮擋剛好漏在縫裡，而那是側髮最常見的幅度。
// checkAnchors 只跑 master frame（中性正視），兩眼本來就該對稱，所以門檻拉到 0.9。
// ---------------------------------------------------------------------------
{
  const cp = manifest.sheet.cellPx;
  const E = C.windowRect(manifest.windows.E, cp);
  const IRIS = C.hexToRgb(manifest.colours.iris);
  const HAIR = C.hexToRgb(manifest.colours.hair);
  const coverLeft = (sh, keep) => {
    const hits = [];
    for (let y = E.y0; y < E.y1; y++) {
      for (let x = E.x0; x < manifest.anchors.faceAxisX * cp; x++) {
        const o = ((Math.floor(4 / 3) * S + y) * SHEET + ((4 % 3) * S + x)) * 4;
        const d = sh.directions.data;
        if (Math.abs(d[o] - IRIS[0]) <= 40 && Math.abs(d[o + 1] - IRIS[1]) <= 40 && Math.abs(d[o + 2] - IRIS[2]) <= 40) {
          hits.push([x, o]);
        }
      }
    }
    if (!hits.length) {
      return;
    }
    const xs = hits.map(([x]) => x);
    const cut = Math.min(...xs) + (Math.max(...xs) - Math.min(...xs) + 1) * (1 - keep);
    for (const [x, o] of hits) {
      if (x < cut) {
        const d = sh.directions.data;
        d[o] = HAIR[0];
        d[o + 1] = HAIR[1];
        d[o + 2] = HAIR[2];
      }
    }
  };
  const errsFor = (sh) => ids(runAll(sh, manifest));
  for (const keep of [0.85, 0.75, 0.65]) {
    const sh = clone(base);
    coverLeft(sh, keep);
    const got = errsFor(sh);
    ok(`（不得誤紅）側髮遮住左眼 ${Math.round((1 - keep) * 100)}% 時瞳孔幾何仍正確，不得硬失敗`,
      !got.includes('SP-7.5/瞳距') && !got.includes('SP-7.5/瞳心不對稱'), `紅了 [${got.join(', ')}]`);
  }
  // ⚠️ 反向：門檻拉高不能把真缺陷一起放掉。**兩眼都沒被遮**而瞳孔真的畫錯時仍須紅。
  {
    const sh = clone(base);
    const iris = C.hexToRgb(manifest.colours.iris);
    const skin = C.hexToRgb(manifest.colours.skin);
    // 把左虹膜整塊往右平移 8px（瞳距變窄），兩眼面積不變
    const moved = [];
    for (let y = E.y0; y < E.y1; y++) {
      for (let x = E.x0; x < manifest.anchors.faceAxisX * cp; x++) {
        const o = ((Math.floor(4 / 3) * S + y) * SHEET + ((4 % 3) * S + x)) * 4;
        const d = sh.directions.data;
        if (Math.abs(d[o] - iris[0]) <= 8 && Math.abs(d[o + 1] - iris[1]) <= 8 && Math.abs(d[o + 2] - iris[2]) <= 8) {
          moved.push([x, y]);
        }
      }
    }
    for (const [x, y] of moved) {
      const o = ((Math.floor(4 / 3) * S + y) * SHEET + ((4 % 3) * S + x)) * 4;
      sh.directions.data.set([skin[0], skin[1], skin[2]], o);
    }
    for (const [x, y] of moved) {
      const o = ((Math.floor(4 / 3) * S + y) * SHEET + ((4 % 3) * S + x + 8)) * 4;
      sh.directions.data.set([iris[0], iris[1], iris[2]], o);
    }
    const got = errsFor(sh);
    ok('門檻拉到 0.9 之後，兩眼都沒被遮而瞳距真的錯 8px 仍須硬失敗',
      got.includes('SP-7.5/瞳距'), `實際紅的是 [${got.join(', ')}]`);
  }
}

// ---------------------------------------------------------------------------
// SP-7.5/頭寬：量的必須是**頭**，不是肩膀。
//
// ⚠️ headBox 原本掃整格。胸上構圖的脖子、鎖骨、裸露肩膀都是膚色，於是 bbox 寬度
// 量到的是肩寬 —— 實測裸肩構圖 0.5742·S（真實頭寬 0.3984），而且**把頭加寬 30px
// 之後那個數字完全不變**：肩膀撐滿了 bbox，頭再怎麼變都影響不到它。
// 現在以 chinY 為界（與 skinMask 同一個分界）。
// ---------------------------------------------------------------------------
{
  const cp = manifest.sheet.cellPx;
  const SKIN = C.hexToRgb(manifest.colours.skin);
  const bare = clone(base);
  const y0 = Math.round(0.62 * cp);
  const y1 = Math.round(0.84 * cp);
  const x0 = Math.round(0.11 * cp);
  const x1 = Math.round(0.89 * cp);
  for (let c = 0; c < CELL_COUNT; c++) {
    const ox = (c % 3) * S;
    const oy = Math.floor(c / 3) * S;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const o = ((oy + y) * SHEET + (ox + x)) * 4;
        if (bare.directions.data[o + 3] !== 255) {
          continue;
        }
        bare.directions.data[o] = SKIN[0];
        bare.directions.data[o + 1] = SKIN[1];
        bare.directions.data[o + 2] = SKIN[2];
      }
    }
  }
  const wClean = (() => {
    const b = C.headBox(base.directions, manifest);
    return (b.x1 - b.x0 + 1) / cp;
  })();
  const wBare = (() => {
    const b = C.headBox(bare.directions, manifest);
    return (b.x1 - b.x0 + 1) / cp;
  })();
  // ⚠️ **數值釘樁，不是區間斷言。**
  // 像素 i 覆蓋 [i, i+1)、中心在 i+0.5；跨度 lo..hi 的中心是 (lo+hi+1)/2。
  // 原本用 (lo+hi)/2，有固定 −0.5 px 偏差 —— 那是 ±0.004·S（±2.048 px）容差的 24%，
  // 白白送掉四分之一的預算。而 0.5 px 遠在容差內，所以**沒有任何 id 層級的斷言
  // 會發現它**（實測：把修正改回去，112 條全綠）。這種系統性偏差只有釘住實測值才擋得住。
  {
    const cpx = manifest.sheet.cellPx;
    const axis = C.silhouetteAxis(base.directions, manifest) / cpx;
    ok(`對稱剪影的臉中軸必須正好落在宣告值上（實測 ${axis.toFixed(5)}）`,
      Math.abs(axis - manifest.anchors.faceAxisX) < 1e-6,
      `差 ${(axis - manifest.anchors.faceAxisX).toFixed(5)}·S —— 像素索引 vs 像素中心？`);
    const eyes = C.eyeCentroids(base.directions, 4, manifest);
    const mid = (eyes.left + eyes.right) / 2 / cpx;
    ok(`左右瞳心中點必須正好落在臉中軸上（實測 ${mid.toFixed(5)}）`,
      Math.abs(mid - manifest.anchors.faceAxisX) < 1e-6,
      `差 ${(mid - manifest.anchors.faceAxisX).toFixed(5)}·S`);
  }

  ok('裸露膚色肩膀不得影響量到的頭寬（headBox 以 chinY 為界）',
    Math.abs(wClean - wBare) < 1e-9, `乾淨 ${wClean.toFixed(4)} vs 裸肩 ${wBare.toFixed(4)}`);
  ok('（不得誤紅）裸露膚色肩膀不得觸發 SP-7.5/頭寬',
    !ids(runAll(bare, manifest)).includes('SP-7.5/頭寬'));
}

// ---------------------------------------------------------------------------
// SP-7.3：能被偽造的量不該當硬失敗，不能被偽造的量才該當。
//
// 本機重現的攻擊：把格 3（應看左）的眼窗內容換成格 5（看右），再於眼窗最左端塗
// N 欄容差內的虹膜色把質心拉回來。塗 8 欄（183 px）時質心由 +12.00 → −7.99、
// 遮罩比率 1.202（< 舊上限 1.25）—— **A–H 全部綠燈**，一格畫反方向的交付就這樣過了。
// 而 SP-7.15 接著要人把診斷表的質心抄進 irisCentroids 當回歸基準，
// 於是受污染的交付重新定義了「正確」。
//
// 規格原本宣稱「要翻 sign 需要 ≥36% 膨脹，而檢查在 ≥25% 觸發，中間有餘裕」——
// 錯的，20.2% 就夠（複審在他們的 fixture 上是 10.8%），攻擊窗正好開在兩者之間。
// ---------------------------------------------------------------------------
{
  const E = C.windowRect(manifest.windows.E, S);
  const iris = C.hexToRgb(manifest.colours.iris);
  const paint = (cols) => {
    const sh = clone(base);
    const o = (c, x, y) => ((Math.floor(c / 3) * S + y) * SHEET + ((c % 3) * S + x)) * 4;
    for (let y = E.y0; y < E.y1; y++) {
      for (let x = E.x0; x < E.x1; x++) {
        const src = o(5, x, y);
        const dst = o(3, x, y);
        for (let k = 0; k < 4; k++) {
          sh.directions.data[dst + k] = sh.directions.data[src + k];
        }
      }
    }
    for (let x = E.x0; x < E.x0 + cols; x++) {
      for (let y = E.y0; y < E.y1; y++) {
        const p = o(3, x, y);
        if (sh.directions.data[p + 3] !== 255) {
          continue;
        }
        sh.directions.data[p] = iris[0];
        sh.directions.data[p + 1] = iris[1];
        sh.directions.data[p + 2] = iris[2];
      }
    }
    return ids(runAll(sh, manifest));
  };
  // 掃過整個攻擊區間 —— 只測 8 欄那一個點的話，下一次調參數時攻擊窗會靜悄悄地
  // 挪到隔壁欄數而斷言照樣綠。
  let allCaught = true;
  const holes = [];
  for (const cols of [6, 7, 8, 9, 10, 12, 14, 16, 20, 24]) {
    const got = paint(cols);
    if (!got.length) {
      allCaught = false;
      holes.push(cols);
    }
  }
  ok('SP-7.3 眼窗污染在整個攻擊區間（6–24 欄）都擋得下來', allCaught,
    `這些欄數全綠：${holes.join(', ')}`);
  ok('SP-7.3 攻擊的關鍵點（8 欄、比率 1.202、舊碼全綠）紅在形狀而非大小',
    paint(8).includes('SP-7.3/眼窗雜塊'));
}

// ---------------------------------------------------------------------------
// SP-2.12 的建議記號位置必須真的畫得出來。
//
// ⚠️ 規格原本建議汗滴 (0.70, 0.26)、怒紋 (0.74, 0.17)。對皮膚遮罩實測，
// 前者只有 14.9% 落在遮罩內、後者是 **0%**（x = 0.740 超出 SP-2.9 顱骨最寬的 0.700 本身，
// 而 y = 0.17 在 SP-2.10 瀏海下緣之上 —— 實測 y <= 0.24 整列沒有任何臉部皮膚）。
// 而 SP-6.6 的上限是 0 個越界像素，所以照規格畫的交付一律硬失敗。
// 這條斷言把「規格建議的位置畫得出來」變成機械的 —— 先前它只是散文，
// 於是 fixture 默默改用別的座標通過，規格繼續建議一組畫不出來的位置。
// ---------------------------------------------------------------------------
{
  const geom = manifest.sheet;
  const cp = geom.cellPx;
  const mask = C.skinMask(base.directions, manifest);
  const inside = (pred) => {
    let total = 0;
    let hit = 0;
    for (let y = 0; y < cp; y++) {
      for (let x = 0; x < cp; x++) {
        if (!pred(x, y)) {
          continue;
        }
        total++;
        if (mask[y * cp + x]) {
          hit++;
        }
      }
    }
    return { total, hit };
  };
  // 腮紅矩形的上緣一度與眼窗 E 重疊（每側 123px），而 SP-7.4 把 E 從記號區 K 排除 ——
  // 照規格畫腮紅會硬失敗。
  // ⚠️ 座標讀 `SP_2_12_MARKS.blush`，**不要在測試裡寫死** ——
  // 寫死的話唯一的變數輸入就只剩 `windows.E`，把規格改回 0.440 仍然全綠。
  // 隔壁的汗滴／怒紋兩條就是讀共用常數並帶對照組的。
  {
    const Erect = C.windowRect(manifest.windows.E, cp);
    const overlapOf = (y0) => {
      let n = 0;
      for (let y = Math.round(y0 * cp); y < Math.round(SP_2_12_MARKS.blush.y1 * cp); y++) {
        for (const [bx0, bx1] of SP_2_12_MARKS.blush.xs) {
          for (let x = Math.round(bx0 * cp); x < Math.round(bx1 * cp); x++) {
            if (x >= Erect.x0 && x < Erect.x1 && y >= Erect.y0 && y < Erect.y1) { n++; }
          }
        }
      }
      return n;
    };
    ok('SP-2.12 建議的腮紅範圍與眼窗 E 不相交（重疊 ' + overlapOf(SP_2_12_MARKS.blush.y0) + ' px）',
      overlapOf(SP_2_12_MARKS.blush.y0) === 0);
    // 對照組：原值 0.440 必須是**會**重疊的，否則上一條在測一個恆真的東西。
    ok('（對照）原建議的腮紅上緣 0.440 確實與 E 重疊（' + overlapOf(0.440) + ' px）',
      overlapOf(0.440) > 0);
    // SP-2.14 強制羽化，所以餘裕要容得下軟邊 —— 剛好不重疊只對硬邊成立。
    const gapPx = Math.round(SP_2_12_MARKS.blush.y0 * cp) - Erect.y1;
    ok('SP-2.12 腮紅上緣離眼窗 E 至少 8px（容得下 SP-2.14 強制的羽化）—— 實測 ' + gapPx + ' px',
      gapPx >= 8);
  }

  const sw = SP_2_12_MARKS.sweat;
  const a = inside((x, y) => {
    const dx = (x - sw.cx * cp) / sw.rx;
    const dy = (y - sw.cy * cp) / sw.ry;
    return dx * dx + dy * dy <= 1;
  });
  ok(`SP-2.12 建議的汗滴位置完全落在 SP-6.6 皮膚遮罩內（${a.hit}/${a.total}）`,
    a.total > 0 && a.hit === a.total);

  const an = SP_2_12_MARKS.anger;
  const b = inside((x, y) =>
    x >= an.x0 * cp && x < an.x1 * cp && y >= an.y0 * cp && y < an.y1 * cp);
  ok(`SP-2.12 建議的怒紋位置完全落在 SP-6.6 皮膚遮罩內（${b.hit}/${b.total}）`,
    b.total > 0 && b.hit === b.total);

  // 原建議位置必須**測得出來是不合格的** —— 否則上面兩條只是在測一個恆真的東西。
  const old = inside((x, y) => {
    const dx = (x - 0.74 * cp) / 11;
    const dy = (y - 0.17 * cp) / 11;
    return dx * dx + dy * dy <= 1;
  });
  ok(`（對照）原建議的怒紋 (0.74, 0.17) 確實無解：${old.hit}/${old.total} 落在遮罩內`,
    old.total > 0 && old.hit === 0);
}

// ---------------------------------------------------------------------------
// validateManifest 的負向覆蓋。
//
// ⚠️ 這一區先前幾乎是空的：77 條斷言裡只有「JSON 壞格式 → ToolError」碰得到
// validateManifest 的約 150 行。雙拼法的正規化是**零覆蓋出貨**的，
// 那正是 FF-4 的 both-keys 情況從未被跑過的原因。
//
// 每一條都配一個「拿掉修正就會轉紅」的形狀，另有兩條「不得誤紅」。
// ---------------------------------------------------------------------------

/** 跑一次 runCheck，回傳 { code, out }；ToolError 記成 2。 */
function runWith(name, patch) {
  const dir = path.join(tmp, name);
  materialise(dir, base, patch);
  const lines = [];
  let code;
  try {
    code = runCheck({ spriteDir: dir, outDir: path.join(tmp, 'o-' + name), log: (s) => lines.push(s) });
  } catch (e) {
    code = e instanceof ToolError ? 2 : -1;
    lines.push(String(e.message));
  }
  return { code, out: lines.join('\n') };
}

{
  // FF-5：對調 stroke 亮度帶。沒有這條驗證，帶會收縮成空集合，
  // 九格全報「量不到描邊」而輸出裡沒有一個字指向 manifest。
  const r = runWith('lum-swap', { stroke: { ...buildManifest().stroke, luminanceMin: 0.24, luminanceMax: 0.18 } });
  ok('FF-5 stroke 亮度帶對調 → ToolError 且訊息指向 manifest',
    r.code === 2 && r.out.includes('stroke.luminanceMin 必須小於 stroke.luminanceMax'),
    `code=${r.code} out=${r.out.slice(0, 200)}`);

  // FF-5b：倒置幅度小於 2×slack 時，先前會被 slack 的外擴「救回來」→ exit 0 PASS，
  // 一個語意上無意義的 manifest 拿到綠燈，描邊檢查跑在被偷偷重建的帶上。
  const r2 = runWith('lum-swap-small', { stroke: { ...buildManifest().stroke, luminanceMin: 0.2, luminanceMax: 0.19 } });
  ok('FF-5b 小幅倒置不得被 slack 救回成 PASS', r2.code === 2, `code=${r2.code}`);
}

{
  // FF-6：兩組 SP-7.5 區間端點倒置 → 接受區間為空 → 每張交付都失敗，
  // 而訊息寫成對畫稿的要求（「必須落在 [0.4, 0.3]·S」），沒有圖能滿足。
  const A = buildManifest().anchors;
  const r = runWith('anchor-inv', { anchors: { ...A, hairTopMinY: 0.12 } });
  ok('FF-6 hairTopMinY >= crownY → ToolError',
    r.code === 2 && r.out.includes('hairTopMinY 必須小於'), `code=${r.code}`);

  const r2 = runWith('anchor-inv2', { anchors: { ...A, maxSilhouetteWidth: 0.3 } });
  ok('FF-6 headWidth >= maxSilhouetteWidth → ToolError',
    r2.code === 2 && r2.out.includes('maxSilhouetteWidth'), `code=${r2.code}`);

  // FF-6b：**生效值**才是對的比較對象。省略選填的 hairTopMinY、把 crownY 壓到
  // 預設 0.048 以下 —— 只比「兩鍵都在」的寫法會漏掉這個，而後果一樣是空區間。
  const withoutHairTop = { ...A, crownY: 0.03 };
  delete withoutHairTop.hairTopMinY;
  const r3 = runWith('anchor-eff', { anchors: withoutHairTop });
  ok('FF-6b 省略 hairTopMinY 而 crownY 低於預設 → 仍然 ToolError（比生效值）',
    r3.code === 2 && r3.out.includes('hairTopMinY 必須小於'), `code=${r3.code} out=${r3.out.slice(0, 200)}`);
}

{
  // D-1：非陣列的 intentionally_empty 先前被強制成 []，結果與「沒宣告」逐位元組相同，
  // 而畫師收到的訊息是「去宣告 intentionally_empty」，指向一個他已經填了的鍵。
  for (const [label, v] of [['物件', { reactions: [8] }], ['字串', 'reactions:8'], ['數字', 8]]) {
    const r = runWith('empty-shape-' + label, { intentionally_empty: v });
    ok(`D-1 intentionally_empty 是${label} → ToolError 而非靜默丟棄`,
      r.code === 2 && r.out.includes('必須是 [{ sheet, cell }] 陣列'), `code=${r.code} out=${r.out.slice(0, 200)}`);
  }
}

{
  // D-1b：**這條才是對 `??` 有鑑別力的形狀** —— 駝峰是空陣列、底線是畸形物件。
  // `[] ?? {...}` 得到 `[]`，而 `[]` 是合法陣列，於是用 `??` 挑一個的寫法會整個驗不到，
  // �capture 師的畸形宣告被靜默丟棄。只有「兩個鍵各自驗形狀」才抓得到。
  const r = runWith('empty-shadow', {
    intentionallyEmpty: [],
    intentionally_empty: { reactions: [8] },
  });
  ok('D-1b 駝峰空陣列遮蔽底線畸形值 → 仍然報出形狀錯誤',
    r.code === 2 && r.out.includes('intentionally_empty 必須是 [{ sheet, cell }] 陣列'),
    `code=${r.code} out=${r.out.slice(0, 240)}`);
}

{
  // ⚠️ `SP-7.3/色盤相撞` 是一條硬失敗，但**出貨時沒有任何變異體**：
  // 色值清單寫錯、colourNear 的引數順序顛倒、或 push 被移進一個永遠走不到的分支，
  // 77 條斷言沒有一條會發現。這裡補上 —— 三個色鍵各驗一次。
  const base2 = buildManifest();
  const irisRgb = C.hexToRgb(base2.colours.iris);
  const tol = base2.colours.irisToleranceRgb;
  const hex = (rgb) => '#' + rgb.map((n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0')).join('');
  for (const key of ['lineart', 'skin', 'hair']) {
    const r = runWith('clash-' + key, {
      colours: { ...base2.colours, [key]: base2.colours.iris },
    });
    ok(`SP-7.3 colours.${key} 撞上虹膜色 → 硬失敗`,
      r.code === 1 && r.out.includes('SP-7.3/色盤相撞'), `code=${r.code}`);
  }
  {
    // ⚠️ **用「近但不等」的顏色，否則容差本身零覆蓋。**
    // 上面三條都是「顏色完全相等」，於是把 irisToleranceRgb 換成字面 0 之後
    // `colourNear(x, x, 0)` 仍然成立 —— 整個檢查存在的理由（容差）沒有被測到。
    // 實測：把 irisTol 改成 0，116 條斷言全綠。
    // 這裡取「每個通道差 tol-2」，在容差內但不相等。
    const near = hex(irisRgb.map((n) => n + (tol - 2)));
    const r = runWith('clash-near', { colours: { ...base2.colours, hair: near } });
    ok(`SP-7.3 髮色落在虹膜色容差內（${near}，差 ${tol - 2} < ${tol}）→ 硬失敗`,
      r.code === 1 && r.out.includes('SP-7.3/色盤相撞'), `code=${r.code} out=${r.out.slice(0, 160)}`);

    // 反向：剛好在容差外的不得誤紅。
    const far = hex(irisRgb.map((n) => n + (tol + 6)));
    const r2 = runWith('clash-far', { colours: { ...base2.colours, hair: far } });
    ok(`（不得誤紅）髮色在容差外（${far}，差 ${tol + 6} > ${tol}）不得報色盤相撞`,
      !r2.out.includes('SP-7.3/色盤相撞'), `out=${r2.out.slice(0, 160)}`);
  }
}

{
  // FF-4：兩種拼法並存且內容不同 —— 先前駝峰的空陣列會無條件吃掉底線的宣告。
  const r = runWith('empty-both', {
    intentionallyEmpty: [],
    intentionally_empty: [{ sheet: 'reactions', cell: 8 }],
  });
  ok('FF-4 兩種拼法並存且內容不同 → ToolError 要求收斂成一種',
    r.code === 2 && r.out.includes('兩種拼法同時存在'), `code=${r.code} out=${r.out.slice(0, 240)}`);
}
fs.rmSync(tmp, { recursive: true, force: true });

// ===========================================================================
console.log('\n[6] SP-7.12 / SP-7.13 的負向要求');
// ---------------------------------------------------------------------------
{
  // ⚠️ **剝掉註解再驗**，這是對原驗收條件的刻意偏離。
  // 計畫原本寫「腳本內 `grep -- '--force|--skip'` 零命中、`grep '\bgit\b'` 零命中」，
  // 但這幾支檔案的檔頭正是在**說明**為什麼不提供旁路、為什麼不能呼叫 git。
  // 照字面驗，唯一的通過方式是把規則的理由從檔案裡刪掉 ——
  // 那會讓下一個維護者看不到「不呼叫 git」是為了保住 asp-test.sh 的 mtime 時序判定，
  // 然後理直氣壯地加一行 `git ls-files` 找素材。要驗的是**行為**不是字面。
  const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const code = ['tools/check-sprite-sheets.mjs', 'tools/lib/png.mjs', 'tools/lib/gif.mjs', 'tools/lib/spriteChecks.mjs']
    .map((f) => strip(fs.readFileSync(path.join(ROOT, f), 'utf8')))
    .join('\n');
  ok('SP-7.12 程式碼中沒有 --force / --skip 旁路', !/--force|--skip/.test(code), '（已剝除註解）');
  ok('SP-7.13 沒有 child_process / 任何外部指令呼叫', !/child_process|execSync|spawnSync|\bexecFile\b/.test(code));
  ok('SP-7.13 程式碼中不出現 git 指令字串', !/['\"`]\s*git[\s'\"`]/.test(code));
  // process.argv 只允許用於「是否被當成進入點執行」的判定，不得用來解析旗標
  const argvUses = (code.match(/process\.argv/g) || []).length;
  ok('process.argv 只被用在進入點判定（2 處）', argvUses <= 2, `實際 ${argvUses} 處`);
}

// ===========================================================================
console.log('\n[7] SP-V.1 盲測的出題與計分');
// ---------------------------------------------------------------------------
{
  let seed = 1;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const per = {};
  const q = buildQuestions(rnd);
  q.forEach((c) => (per[c] = (per[c] || 0) + 1));
  const expectTotal = MIN_QUESTIONS_PER_CELL * 8;
  ok(
    `每個非中央格 ${MIN_QUESTIONS_PER_CELL} 題、共 ${expectTotal} 題`,
    q.length === expectTotal && Object.values(per).every((n) => n === MIN_QUESTIONS_PER_CELL),
    `${q.length} 題 / ${JSON.stringify(per)}`
  );
  ok('中央格不出題（它沒有正確答案）', !(CENTER_CELL in per));

  // ⚠️ **洗牌要用分佈檢定，不是「相鄰兩題不同」。**
  // 原本的斷言是 `q.slice(0,8).some((c,i) => i>0 && c !== q[i-1])` —— 實測把整個
  // Fisher-Yates 迴圈刪掉（buildQuestions 回傳 [0,0,...,1,1,...] 逐格連排），
  // 那條斷言**照樣通過**，因為未洗牌的陣列第 0 與第 1 項也可能不同。它是裝飾。
  // 改成：跑 3000 輪，看每個非中央格出現在**第一題**的次數是否接近 1/8。
  // 未洗牌時第一題恆為格 0，這個檢定必定紅。
  {
    const ROUNDS = 3000;
    const first = {};
    for (let i = 0; i < ROUNDS; i++) {
      const qq = buildQuestions(rnd);
      first[qq[0]] = (first[qq[0]] || 0) + 1;
    }
    const cells = Object.keys(first);
    const expectEach = ROUNDS / 8;
    const worst = Math.max(...Object.values(first).map((n) => Math.abs(n - expectEach) / expectEach));
    ok(
      `洗牌均勻：${ROUNDS} 輪裡第一題落在 8 個方向的分佈，最大偏離 ${(worst * 100).toFixed(1)}%`,
      cells.length === 8 && worst < 0.25,
      `出現過的首題格：${cells.join(',')}；分佈 ${JSON.stringify(first)}`
    );
  }

  ok('全對 → 通過', score(q, q.slice()).passed);

  const withNulls = q.map((c, i) => (i % 2 === 0 ? null : c));
  const rNull = score(q, withNulls);
  ok('「不確定」計為答錯（SP-V.1 明文）', rNull.overallPct === 50 && !rNull.passed);
  ok('誤判去向記錄「不確定」', rNull.confusion.some((c) => c.gotLabel === '不確定'));

  // 第二條門檻存在的理由：七個方向全對、一個全錯 → 整體仍達標但必須未通過
  const oneBad = q.map((c) => (c === 6 ? 7 : c));
  const rBad = score(q, oneBad);
  ok('整體達標但單一方向 0% → 未通過', rBad.overallOk && !rBad.perDirectionOk && !rBad.passed,
    `整體 ${rBad.overallPct}% / 最弱 ${rBad.worst.pct}%`);
  ok('回饋說得出「被誤判成什麼」', rBad.confusion[0].wantLabel === '左下' && rBad.confusion[0].gotLabel === '正下');

  // ⚠️ **沒被問到的方向必須 fail-closed。** 原本 perDirection 以「被問到的格」為 key，
  // 所以漏掉的方向不會出現在 directions 裡，也就永遠不會讓門檻失敗 ——
  // 一份在該方向完全讀不出來的交付會拿到「通過」。
  {
    const partial = q.filter((c) => c !== 6);
    const rp = score(partial, partial.slice());
    ok('漏問一個方向且其餘全對 → 不得通過', rp.overallPct === 100 && !rp.passed && !rp.coverageOk,
      `passed=${rp.passed} coverageOk=${rp.coverageOk}`);
    ok('報告指名漏掉哪一個方向', rp.missingLabels.join() === '左下', rp.missingLabels.join());
    const only = [0, 0, 0, 0];
    ok('只問一個方向且全對 → 不得通過', !score(only, only.slice()).passed);
  }

  // 門檻邊界：規格寫「≥85%」與「低於 60%」，所以 85.0 與 60.0 都通過
  const w = (pct) => ({ pct, label: 'x' });
  ok('整體 85.0 過 / 84.9 不過', verdict(85.0, w(100)).overallOk && !verdict(84.9, w(100)).overallOk);
  ok('單方向 60.0 過 / 59.9 不過', verdict(100, w(60.0)).perDirectionOk && !verdict(100, w(59.9)).perDirectionOk);

  // 每方向題數決定「實際生效的門檻」是 ceil(0.6n)/n。n=4 時那是 75% 而不是 60%。
  {
    const need = Math.min(...Array.from({ length: MIN_QUESTIONS_PER_CELL + 1 }, (_, k) => k).filter(
      (k) => k / MIN_QUESTIONS_PER_CELL >= 0.6
    ));
    ok(
      `每方向 ${MIN_QUESTIONS_PER_CELL} 題時實際門檻正好是 60%（不是量化後的更高值）`,
      Math.abs(need / MIN_QUESTIONS_PER_CELL - 0.6) < 1e-9,
      `需答對 ${need}/${MIN_QUESTIONS_PER_CELL} = ${((need / MIN_QUESTIONS_PER_CELL) * 100).toFixed(1)}%`
    );
  }

  // 格號→background-position：頁面與計分共用同一支，頁面不自己抄
  {
    // ⚠️ **這條原本只測 0 / 4 / 8，而那正好是對角線** —— 轉置下不變的那三格。
    // 把算式的兩項對調（`${Math.trunc(c/3)*50}% ${(c%3)*50}%`，也就是函式自己的
    // docstring 點名警告的那個一 token 錯誤），九格裡有六格會變，
    // 而舊斷言測的三格一格都不在其中：selftest 照樣 100% 全綠、閘門照樣放行，
    // 而盲測頁每一個非中央方向都會顯示錯的格，完美的交付會得 3/80。
    // 逐格比對整張表，不要只挑幾格。
    const WANT = ['0% 0%', '50% 0%', '100% 0%', '0% 50%', '50% 50%', '100% 50%', '0% 100%', '50% 100%', '100% 100%'];
    const got = Array.from({ length: 9 }, (_, c) => cellToBackgroundPosition(c));
    const bad = got.map((g, c) => (g === WANT[c] ? null : `格${c}: ${g} ≠ ${WANT[c]}`)).filter(Boolean);
    ok('cellToBackgroundPosition 九格全部正確（row-major，含六個非對角格）',
      bad.length === 0, bad.join('; '));
  }
  {
    const html = fs.readFileSync(path.join(ROOT, 'tools/blind-test/index.html'), 'utf8');
    ok('index.html 不自己抄一份格號算式', !/\(cell % 3\)\s*\*\s*50/.test(html));
    ok('index.html 載圖失敗時的接線（存在性，非行為）', html.includes('probe.onerror'));
    // ⚠️ 尺寸預檢不得用「邊長可被 3 整除」。舞台是 background-size: 300% 300%，
    // 來源邊長跟顯示正確性無關；而那條規則擋掉 1024²/2048²（常見的校稿尺寸）
    // 卻放行 1533²，錯誤訊息還叫人把邊長改成可被 3 整除 ——
    // 照做會產出一張 SP-7.1 接著會退掉的圖（SP-7.1 要的是正好 1536×1536）。
    // ⚠️ **尺寸預檢改測真的函式，不測字串拼法。**
    // 這三條原本是 `html.includes('sizeNote')` 之類 —— 釘的是拼法不是行為：
    // 六個 mutate-run-revert 全部保留拼法、打壞行為而 selftest 全綠，
    // 其中一個直接把已移除的「邊長須可被 3 整除」規則原封不動加回去。
    // 判斷已搬進 scoring.mjs 的 preflightError()，這裡餵真的數字。
    {
      const cases = [
        [1536, 1536, '', ''],
        [1533, 1533, '', '1533'],
        [1024, 1024, '', '1024'],
        [2048, 2048, '', '2048'],
        [1536, 1535, '必須是正方形', ''],
        [0, 0, '讀不到圖片尺寸', ''],
      ];
      const bad = [];
      for (const [w, h, wantFatal, wantNote] of cases) {
        const r = preflightError(w, h);
        const fatalOk = wantFatal ? r.fatal.includes(wantFatal) : r.fatal === '';
        const noteOk = wantNote ? r.note.includes(wantNote) : r.note === '';
        if (!fatalOk || !noteOk) {
          bad.push(`${w}×${h}: fatal=${JSON.stringify(r.fatal)} note=${JSON.stringify(r.note)}`);
        }
      }
      ok('preflightError 六個尺寸的判定正確（1024/2048/1533 照常出題並提示，非正方形拒絕）',
        bad.length === 0, bad.join(' | '));
      ok('preflightError 不用「可被 3 整除」規則（1024 與 2048 必須開始出題）',
        preflightError(1024, 1024).fatal === '' && preflightError(2048, 2048).fatal === '');
    }
    // 以下兩條是**接線存在性**檢查，不是行為檢查 —— DOM 事件接線在無瀏覽器的
    // selftest 裡測不到。它們擋的是「整段被刪掉」，擋不住「還在但壞了」。
    // 真正的行為驗證要跑 playwright（本次以它實測過：重選同一路徑的 change 事件
    // 由 1 變 2、尺寸預檢五種輸入全部正確），但那不在 commit 閘裡。
    ok('index.html 有點擊防抖的接線（存在性，非行為）', html.includes('lastAnswerAt'));
    ok('index.html 選完檔清掉 input value 的接線（存在性，非行為）',
      /\.value\s*=\s*''/.test(html));
  }

  let threw = false;
  try {
    score(q, q.slice(0, 5));
  } catch {
    threw = true;
  }
  ok('題數與答案數不符時丟錯而非靜默計分', threw);
}

// ---------------------------------------------------------------------------
console.log('\n[8] §11 會動的部位（parts.png）');
// ---------------------------------------------------------------------------
{
  // 合成部位圖：身體 = directions 中性格挖掉「尾巴區」、尾巴 = 被挖掉的那塊；噴水與三張描邊是區內的小色塊。
  const zones = [
    { x0: 0.6, x1: 0.92, y0: 0.66, y1: 0.92 },
    { x0: 0.1, x1: 0.4, y0: 0.04, y1: 0.2 },
  ];
  const partsMeta = {
    cells: ['body-stroke', 'tail-stroke', 'spout-stroke', 'tail', 'spout', 'body'],
    origins: { tail: [0.66, 0.84], spout: [0.25, 0.18] },
    zones,
    tolerance: 2,
  };
  const zonePx = zones.map((z) => C.windowRect(z, S));

  const buildParts = () => {
    const sheet = { width: SHEET, height: SHEET, data: new Uint8Array(SHEET * SHEET * 4) };
    const master = C.cellView(base.directions, 4, buildManifest().sheet);
    const [tz, sz] = zonePx;
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const inTail = x >= tz.x0 && x < tz.x1 && y >= tz.y0 && y < tz.y1;
        put(sheet, inTail ? 3 : 5, x, y, master.px(x, y));
      }
    }
    for (const [cell, z, dx] of [[0, tz, 4], [1, tz, 20], [2, sz, 4], [4, sz, 24]]) {
      for (let y = z.y0 + 4; y < z.y0 + 14; y++) {
        for (let x = z.x0 + dx; x < z.x0 + dx + 10; x++) {
          put(sheet, cell, x, y, [0x6e, 0x76, 0x81, 255]);
        }
      }
    }
    return sheet;
  };

  const runParts = (name, { mutate, patch = {}, meta = partsMeta, file = true, key = true } = {}) => {
    const dir = path.join(tmp, name);
    const sheet = buildParts();
    mutate?.(sheet);
    const buf = encodePng(SHEET, SHEET, sheet.data);
    const same = buildSheets();
    const m = buildManifest();
    // 九個視線格同一張臉（features.gaze = false）：部位只有一套身體。
    const still = clone(same);
    const centre = C.cellView(same.directions, 4, m.sheet);
    for (let c = 0; c < CELL_COUNT; c++) {
      for (let y = 0; y < S; y++) {
        for (let x = 0; x < S; x++) {
          put(still.directions, c, x, y, centre.px(x, y));
        }
      }
    }
    const manifestPatch = { features: { gaze: false }, ...patch };
    if (key) {
      manifestPatch.parts = meta;
    }
    const written = materialise(dir, still, manifestPatch);
    if (file) {
      fs.writeFileSync(path.join(dir, 'parts.png'), buf);
    }
    if (key) {
      written.sha256.parts ??= crypto.createHash('sha256').update(buf).digest('hex');
      fs.writeFileSync(path.join(dir, 'sprite-manifest.json'), JSON.stringify(written));
    }
    const lines = [];
    let code;
    try {
      code = runCheck({ spriteDir: dir, outDir: path.join(tmp, 'o-' + name), log: (x) => lines.push(x) });
    } catch (e) {
      code = e instanceof ToolError ? 2 : -1;
      lines.push(String(e.message));
    }
    return { code, out: lines.join('\n') };
  };

  const fill = (cell, x0, y0, rgba) => (sheet) => {
    for (let y = y0; y < y0 + 8; y++) {
      for (let x = x0; x < x0 + 8; x++) {
        put(sheet, cell, x, y, rgba);
      }
    }
  };
  const red = [0xff, 0, 0, 255];
  const expectRed = (label, r, id, code = 1) =>
    ok(label, r.code === code && r.out.includes(id), `code=${r.code} out=${r.out.slice(-600)}`);

  const green = runParts('parts-green');
  ok('§11 合規部位圖 → exit 0', green.code === 0, green.out.slice(-800));

  expectRed('臉窗裡的身體像素被改 → SP-11.3', runParts('parts-face', { mutate: fill(5, 250, 190, red) }), 'SP-11.3/靜止合成');
  expectRed('動作區外的身體像素被改 → SP-11.3', runParts('parts-repaint', { mutate: fill(5, 40, 250, red) }), 'SP-11.3/靜止合成');
  expectRed(
    '動作區蓋到臉窗 → SP-11.4',
    runParts('parts-zone-face', { meta: { ...partsMeta, zones: [...zones, { x0: 0.3, x1: 0.5, y0: 0.3, y1: 0.4 }] } }),
    'SP-11.4/動作區蓋到臉'
  );
  expectRed('部位畫進透明帶 → SP-11.2', runParts('parts-margin', { mutate: fill(4, 2, 2, red) }), 'SP-11.2/透明帶');
  expectRed('空格被畫了東西 → SP-11.1', runParts('parts-extra', { mutate: fill(7, 100, 100, red) }), 'SP-11.1/格內容');
  expectRed(
    '尾巴格是空的 → SP-11.1',
    runParts('parts-empty', {
      mutate: (sh) => {
        for (let y = 0; y < S; y++) {
          for (let x = 0; x < S; x++) {
            put(sh, 3, x, y, [0, 0, 0, 0]);
          }
        }
      },
    }),
    'SP-11.1/格內容'
  );
  expectRed('視線功能開著卻有部位圖 → SP-11.5', runParts('parts-gaze', { patch: { features: { gaze: true } } }), 'SP-11.5/視線');
  expectRed(
    '三張合計超過上限 → SP-7.8',
    runParts('parts-budget', { patch: { budget: { perSheetBytes: 10_000_000, totalBytes: 1024 } } }),
    'SP-7.8/合計體積'
  );
  expectRed('manifest 有 parts 而 parts.png 不在 → ToolError', runParts('parts-nofile', { file: false, patch: {} }), 'parts.png', 2);
  expectRed('parts.png 在而 manifest 沒宣告 parts（刪鍵不得關掉檢查）', runParts('parts-nokey', { key: false }), 'parts.png', 2);
  expectRed(
    '換部位圖不更新 manifest → sha256',
    runParts('parts-sha', { patch: { sha256: { directions: '0'.repeat(64), reactions: '0'.repeat(64), parts: '0'.repeat(64) } } }),
    'sha256'
  );
  expectRed('tolerance 放到 200 → ToolError', runParts('parts-tol', { meta: { ...partsMeta, tolerance: 200 } }), 'parts.tolerance', 2);
}

console.log(`\n${passed} 通過 / ${failed} 失敗`);
process.exit(failed === 0 ? 0 : 1);
