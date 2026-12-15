// ==UserScript==
// @name         GPTK Date Restorer
// @namespace    local.photos.audit
// @version      2.0.0
// @description  Restore exact photo/video dates via window.gptkApi.setItemsTimestamp using a local JSON fix file (O(1) index, leap-year/UTC/E7 safe, 429 backoff, Trusted-Types compliant)
// @match        https://photos.google.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

((globalScope) => {
  'use strict';

  const STORAGE_KEY = 'gptk_date_restorer_v2_state';
  const LEGACY_STORAGE_KEY = 'gptk_date_restorer_v1_idx';
  const BATCH_SIZE = 50;
  const DELAY_MS = 1500;
  const MIN_EPOCH_SEC = -2208988800; // 1900-01-01T00:00:00Z
  const MAX_EPOCH_SEC = 4133980799;  // 2100-12-31T23:59:59Z
  const MIN_TZ_SEC = -43200;         // UTC-12:00
  const MAX_TZ_SEC = 50400;          // UTC+14:00

  const EDITED_SUFFIXES = [
    '-edited',
    '_edited',
    '-bearbeitet',
    '-modifié',
    '-modifie',
    '-modificato',
    '-editado',
    '-bewerkt',
    '-edytowane',
  ];

  let wasmBackend = null;

  function registerWasmMatcher(mod) {
    if (
      mod &&
      typeof mod.parse_filename_date_packed === 'function' &&
      typeof mod.match_date_batch_packed === 'function' &&
      typeof mod.normalize_timestamps_and_tz === 'function' &&
      typeof mod.normalize_e7_coords === 'function' &&
      typeof mod.validate_gregorian_date === 'function' &&
      typeof mod.canonicalize_filename === 'function'
    ) {
      wasmBackend = mod;
      return true;
    }
    wasmBackend = null;
    return false;
  }

  function getMatcherBackend() {
    return wasmBackend ? 'rust-wasm' : 'pure-js';
  }

  // -------------------------------------------------------------------------
  // Gregorian Calendar, UTC Epoch, Timezone & E7 GPS Helpers (Zero-Alloc)
  // -------------------------------------------------------------------------

  function isLeapYear(year) {
    return (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);
  }

  function daysInMonth(year, month) {
    if (month === 2) return isLeapYear(year) ? 29 : 28;
    if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
    if (month >= 1 && month <= 12) return 31;
    return 0;
  }

  function validateGregorianDate(year, month, day, hour = 0, minute = 0, second = 0) {
    if (wasmBackend) {
      return wasmBackend.validate_gregorian_date(year | 0, month >>> 0, day >>> 0, hour >>> 0, minute >>> 0, second >>> 0);
    }
    if (!Number.isInteger(year) || year < 1900 || year > 2100) return false;
    if (!Number.isInteger(month) || month < 1 || month > 12) return false;
    const dim = daysInMonth(year, month);
    return (
      Number.isInteger(day) && day >= 1 && day <= dim &&
      Number.isInteger(hour) && hour >= 0 && hour <= 23 &&
      Number.isInteger(minute) && minute >= 0 && minute <= 59 &&
      Number.isInteger(second) && second >= 0 && second <= 59
    );
  }

  // Howard Hinnant's proleptic Gregorian days-from-civil algorithm (exact for pre-1970 & post-1970).
  function civilToUnixSec(year, month, day, hour = 0, minute = 0, second = 0) {
    const y = year - (month <= 2 ? 1 : 0);
    const era = Math.floor(y / 400);
    const yoe = y - era * 400;
    const doy = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
    const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    const days = era * 146097 + doe - 719468;
    return days * 86400 + hour * 3600 + minute * 60 + second;
  }

  function normalizeTimestampSec(ts) {
    if (ts === null || ts === undefined) return NaN;
    const num = Number(ts);
    if (!Number.isFinite(num)) return NaN;
    // Use Math.abs so negative pre-1970 millisecond timestamps are handled accurately.
    const sec = Math.abs(num) > 1e11 ? Math.trunc(num / 1000) : Math.trunc(num);
    if (sec < MIN_EPOCH_SEC || sec > MAX_EPOCH_SEC) return NaN;
    return sec === 0 ? 0 : sec;
  }

  function normalizeTimezoneSec(tz, flipSign = false) {
    if (tz === null || tz === undefined) return 0;
    const num = Number(tz);
    if (!Number.isFinite(num)) return 0;
    let sec = Math.abs(num) > 100000 ? Math.round(num / 1000) : Math.round(num);
    if (flipSign) sec = -sec;
    if (sec < MIN_TZ_SEC || sec > MAX_TZ_SEC) return 0;
    return sec === 0 ? 0 : sec;
  }

  function normalizeTimestampsAndTzBatch(tsArr, tzArr, flipSign = false) {
    const n = Math.min(tsArr.length, tzArr.length);
    if (wasmBackend) {
      const tsF64 = tsArr instanceof Float64Array ? tsArr : Float64Array.from(tsArr);
      const tzF64 = tzArr instanceof Float64Array ? tzArr : Float64Array.from(tzArr);
      return wasmBackend.normalize_timestamps_and_tz(tsF64, tzF64, Boolean(flipSign));
    }
    const out = new Float64Array(n * 2);
    for (let i = 0; i < n; i += 1) {
      out[i * 2] = normalizeTimestampSec(tsArr[i]);
      out[i * 2 + 1] = normalizeTimezoneSec(tzArr[i], flipSign);
    }
    return out;
  }

  function normalizeE7CoordsBatch(latE7Arr, lonE7Arr) {
    const n = Math.min(latE7Arr.length, lonE7Arr.length);
    if (wasmBackend) {
      const laI32 = latE7Arr instanceof Int32Array ? latE7Arr : Int32Array.from(latE7Arr);
      const loI32 = lonE7Arr instanceof Int32Array ? lonE7Arr : Int32Array.from(lonE7Arr);
      return wasmBackend.normalize_e7_coords(laI32, loI32);
    }
    const out = new Float64Array(n * 2);
    for (let i = 0; i < n; i += 1) {
      const la = latE7Arr[i] | 0;
      const lo = lonE7Arr[i] | 0;
      if ((la === 0 && lo === 0) || la < -900000000 || la > 900000000 || lo < -1800000000 || lo > 1800000000) {
        out[i * 2] = NaN;
        out[i * 2 + 1] = NaN;
      } else {
        out[i * 2] = la / 1e7;
        out[i * 2 + 1] = lo / 1e7;
      }
    }
    return out;
  }

  function formatTzOffset(tzSec) {
    const sign = tzSec >= 0 ? '+' : '-';
    const abs = Math.abs(Math.round(tzSec));
    const hh = String(Math.floor(abs / 3600)).padStart(2, '0');
    const mm = String(Math.floor((abs % 3600) / 60)).padStart(2, '0');
    return `${sign}${hh}:${mm}`;
  }

  function fmtTs(ts, tz) {
    const sec = normalizeTimestampSec(ts);
    if (!Number.isFinite(sec)) return 'invalid';
    const tzSec = normalizeTimezoneSec(tz, false);
    const ms = sec * 1000;
    const utc = new Date(ms).toISOString().slice(0, 19) + 'Z';
    const loc = new Date(ms + tzSec * 1000).toISOString().slice(0, 19);
    return `${loc} (UTC ${utc}, tz ${formatTzOffset(tzSec)})`;
  }

  // -------------------------------------------------------------------------
  // Filename Date Parsing & Canonicalization (100% Rust/WASM Parity)
  // -------------------------------------------------------------------------

  function isDigitCode(c) { return c >= 48 && c <= 57; }
  function isSepCode(c) { return c === 45 || c === 95 || c === 46 || c === 32 || c === 84 || c === 116; }
  function isDateSepCode(c) { return c === 45 || c === 95 || c === 46; }
  function isTimeSepCode(c) { return c === 45 || c === 95 || c === 46 || c === 58; }

  function parseDigits2(s, i) {
    return (s.charCodeAt(i) - 48) * 10 + (s.charCodeAt(i + 1) - 48);
  }

  function parseDigits4(s, i) {
    return (
      (s.charCodeAt(i) - 48) * 1000 +
      (s.charCodeAt(i + 1) - 48) * 100 +
      (s.charCodeAt(i + 2) - 48) * 10 +
      (s.charCodeAt(i + 3) - 48)
    );
  }

  function basenameOf(raw) {
    const s = String(raw ?? '');
    const slash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return slash >= 0 ? s.slice(slash + 1) : s;
  }

  function parseFilenameDateJs(filename) {
    const base = basenameOf(filename);
    const n = base.length;

    // Pattern 1: Separated YYYY[-_.]MM[-_.]DD (optional HH[-_.:]MM[-_.:]SS)
    for (let i = 0; i + 10 <= n; i += 1) {
      if (
        (i === 0 || !isDigitCode(base.charCodeAt(i - 1))) &&
        isDigitCode(base.charCodeAt(i)) &&
        isDigitCode(base.charCodeAt(i + 1)) &&
        isDigitCode(base.charCodeAt(i + 2)) &&
        isDigitCode(base.charCodeAt(i + 3)) &&
        isDateSepCode(base.charCodeAt(i + 4)) &&
        isDigitCode(base.charCodeAt(i + 5)) &&
        isDigitCode(base.charCodeAt(i + 6)) &&
        base.charCodeAt(i + 7) === base.charCodeAt(i + 4) &&
        isDigitCode(base.charCodeAt(i + 8)) &&
        isDigitCode(base.charCodeAt(i + 9)) &&
        (i + 10 === n || !isDigitCode(base.charCodeAt(i + 10)))
      ) {
        const year = parseDigits4(base, i);
        const month = parseDigits2(base, i + 5);
        const day = parseDigits2(base, i + 8);
        if (year >= 1970 && year <= 2100 && day >= 1 && day <= daysInMonth(year, month)) {
          if (
            i + 19 <= n &&
            isSepCode(base.charCodeAt(i + 10)) &&
            isDigitCode(base.charCodeAt(i + 11)) &&
            isDigitCode(base.charCodeAt(i + 12)) &&
            isTimeSepCode(base.charCodeAt(i + 13)) &&
            isDigitCode(base.charCodeAt(i + 14)) &&
            isDigitCode(base.charCodeAt(i + 15)) &&
            isTimeSepCode(base.charCodeAt(i + 16)) &&
            isDigitCode(base.charCodeAt(i + 17)) &&
            isDigitCode(base.charCodeAt(i + 18)) &&
            (i + 19 === n || !isDigitCode(base.charCodeAt(i + 19)))
          ) {
            const hh = parseDigits2(base, i + 11);
            const mm = parseDigits2(base, i + 14);
            const ss = parseDigits2(base, i + 17);
            if (hh <= 23 && mm <= 59 && ss <= 59) {
              return { timestampSec: civilToUnixSec(year, month, day, hh, mm, ss), confidence: 2 };
            }
          }
          return { timestampSec: civilToUnixSec(year, month, day, 12, 0, 0), confidence: 1 };
        }
      }
    }

    // Pattern 2: Compact YYYYMMDD (optional sep + HHMMSS[mmm])
    for (let j = 0; j + 8 <= n; j += 1) {
      if (
        (j === 0 || !isDigitCode(base.charCodeAt(j - 1))) &&
        isDigitCode(base.charCodeAt(j)) &&
        isDigitCode(base.charCodeAt(j + 1)) &&
        isDigitCode(base.charCodeAt(j + 2)) &&
        isDigitCode(base.charCodeAt(j + 3)) &&
        isDigitCode(base.charCodeAt(j + 4)) &&
        isDigitCode(base.charCodeAt(j + 5)) &&
        isDigitCode(base.charCodeAt(j + 6)) &&
        isDigitCode(base.charCodeAt(j + 7)) &&
        (j + 8 === n || !isDigitCode(base.charCodeAt(j + 8)))
      ) {
        const year = parseDigits4(base, j);
        const month = parseDigits2(base, j + 4);
        const day = parseDigits2(base, j + 6);
        if (year >= 1970 && year <= 2100 && day >= 1 && day <= daysInMonth(year, month)) {
          if (j + 15 <= n && isSepCode(base.charCodeAt(j + 8))) {
            let digits = 0;
            while (j + 9 + digits < n && isDigitCode(base.charCodeAt(j + 9 + digits))) digits += 1;
            if (digits === 6 || digits === 9) {
              const hh = parseDigits2(base, j + 9);
              const mm = parseDigits2(base, j + 11);
              const ss = parseDigits2(base, j + 13);
              if (hh <= 23 && mm <= 59 && ss <= 59) {
                return { timestampSec: civilToUnixSec(year, month, day, hh, mm, ss), confidence: 2 };
              }
            }
          }
          return { timestampSec: civilToUnixSec(year, month, day, 12, 0, 0), confidence: 1 };
        }
      }
    }

    // Pattern 3: Compact 14-digit YYYYMMDDHHMMSS
    for (let k = 0; k + 14 <= n; k += 1) {
      if ((k === 0 || !isDigitCode(base.charCodeAt(k - 1))) && (k + 14 === n || !isDigitCode(base.charCodeAt(k + 14)))) {
        let allDigits = true;
        for (let d = 0; d < 14; d += 1) {
          if (!isDigitCode(base.charCodeAt(k + d))) { allDigits = false; break; }
        }
        if (allDigits) {
          const year = parseDigits4(base, k);
          const month = parseDigits2(base, k + 4);
          const day = parseDigits2(base, k + 6);
          const hh = parseDigits2(base, k + 8);
          const mm = parseDigits2(base, k + 10);
          const ss = parseDigits2(base, k + 12);
          if (year >= 1970 && year <= 2100 && day >= 1 && day <= daysInMonth(year, month) && hh <= 23 && mm <= 59 && ss <= 59) {
            return { timestampSec: civilToUnixSec(year, month, day, hh, mm, ss), confidence: 2 };
          }
        }
      }
    }

    return { timestampSec: NaN, confidence: 0 };
  }

  function canonicalizeFilenameJs(raw) {
    let out = basenameOf(raw).trim().toLowerCase();
    if (out.endsWith('.supplemental-metadata.json')) {
      out = out.slice(0, -'.supplemental-metadata.json'.length);
    } else if (out.endsWith('.json')) {
      out = out.slice(0, -'.json'.length);
    }

    const dot = out.lastIndexOf('.');
    if (dot > 0) {
      const extLen = out.length - dot - 1;
      if (extLen >= 2 && extLen <= 5) {
        let alnum = true;
        for (let i = dot + 1; i < out.length; i += 1) {
          const c = out.charCodeAt(i);
          if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 122))) { alnum = false; break; }
        }
        if (alnum) out = out.slice(0, dot);
      }
    }

    // Strip trailing duplicate counter like `(1)` or ` (12)`
    while (true) {
      out = out.trimEnd();
      if (out.endsWith(')')) {
        const open = out.lastIndexOf('(');
        if (open > 0) {
          const insideLen = out.length - open - 2;
          if (insideLen >= 1 && insideLen <= 4) {
            let digitsOnly = true;
            for (let i = open + 1; i < out.length - 1; i += 1) {
              if (!isDigitCode(out.charCodeAt(i))) { digitsOnly = false; break; }
            }
            if (digitsOnly) {
              const stripped = out.slice(0, open).trimEnd();
              if (stripped.length > 0) {
                out = stripped;
                continue;
              }
            }
          }
        }
      }
      break;
    }

    for (let i = 0; i < EDITED_SUFFIXES.length; i += 1) {
      const suf = EDITED_SUFFIXES[i];
      if (out.endsWith(suf) && out.length > suf.length) {
        out = out.slice(0, -suf.length);
        break;
      }
    }
    return out;
  }

  function canonicalizeFilename(raw) {
    if (wasmBackend) return wasmBackend.canonicalize_filename(String(raw ?? ''));
    return canonicalizeFilenameJs(raw);
  }

  function packUtf8Strings(strings) {
    const encoder = new TextEncoder();
    const count = strings.length;
    const offs = new Uint32Array(count + 1);
    const encoded = new Array(count);
    let total = 0;
    for (let i = 0; i < count; i += 1) {
      const bytes = encoder.encode(String(strings[i] ?? ''));
      encoded[i] = bytes;
      total += bytes.length;
      offs[i + 1] = total;
    }
    const buf = new Uint8Array(total);
    for (let i = 0; i < count; i += 1) {
      buf.set(encoded[i], offs[i]);
    }
    return { bytes: buf, offs };
  }

  function parseFilenameDateBatch(filenames) {
    if (filenames.length === 0) return new Float64Array(0);
    if (wasmBackend) {
      if (typeof wasmBackend.parse_filename_date_delimited === 'function') {
        return wasmBackend.parse_filename_date_delimited(filenames.join('\0'));
      }
      const packed = packUtf8Strings(filenames);
      return wasmBackend.parse_filename_date_packed(packed.bytes, packed.offs);
    }
    const n = filenames.length;
    const out = new Float64Array(n * 2);
    for (let i = 0; i < n; i += 1) {
      const r = parseFilenameDateJs(filenames[i]);
      out[i * 2] = r.timestampSec;
      out[i * 2 + 1] = r.confidence;
    }
    return out;
  }

  function matchDateBatch(libNames, fixNames, fixTsSec, options = {}) {
    const toleranceSec = options.toleranceSec ?? 2;
    const allowFilenameFallback = options.allowFilenameFallback !== false;

    if (libNames.length === 0) return new Int32Array(0);
    if (wasmBackend) {
      const tsArr = fixTsSec instanceof Float64Array ? fixTsSec : Float64Array.from(fixTsSec);
      if (typeof wasmBackend.match_date_batch_delimited === 'function') {
        return wasmBackend.match_date_batch_delimited(
          libNames.join('\0'),
          fixNames.length ? fixNames.join('\0') : '',
          tsArr,
          toleranceSec,
          allowFilenameFallback,
        );
      }
      const libPacked = packUtf8Strings(libNames);
      const fixPacked = packUtf8Strings(fixNames);
      return wasmBackend.match_date_batch_packed(
        libPacked.bytes,
        libPacked.offs,
        fixPacked.bytes,
        fixPacked.offs,
        tsArr,
        toleranceSec,
        allowFilenameFallback,
      );
    }

    const fixN = Math.min(fixNames.length, fixTsSec.length);
    const exactMap = new Map();
    const canonMap = new Map();

    for (let f = 0; f < fixN; f += 1) {
      const raw = String(fixNames[f] ?? '');
      if (!raw) continue;
      const ts = normalizeTimestampSec(fixTsSec[f]);
      if (!Number.isFinite(ts)) continue;

      const exact = basenameOf(raw).trim().toLowerCase();
      if (exact) {
        const prev = exactMap.get(exact);
        if (prev === undefined) {
          exactMap.set(exact, f);
        } else if (prev >= 0 && Math.abs(normalizeTimestampSec(fixTsSec[prev]) - ts) > toleranceSec) {
          exactMap.set(exact, -2);
        }
      }

      const canon = canonicalizeFilenameJs(raw);
      if (canon) {
        const prev = canonMap.get(canon);
        if (prev === undefined) {
          canonMap.set(canon, f);
        } else if (prev >= 0 && Math.abs(normalizeTimestampSec(fixTsSec[prev]) - ts) > toleranceSec) {
          canonMap.set(canon, -2);
        }
      }
    }

    const libN = libNames.length;
    const out = new Int32Array(libN * 2);
    for (let i = 0; i < libN; i += 1) {
      const raw = String(libNames[i] ?? '');
      if (!raw) {
        out[i * 2] = -1;
        out[i * 2 + 1] = 0;
        continue;
      }
      const exact = basenameOf(raw).trim().toLowerCase();
      const exactHit = exactMap.get(exact);
      if (exactHit !== undefined) {
        out[i * 2] = exactHit;
        out[i * 2 + 1] = exactHit === -2 ? 3 : 1;
        continue;
      }
      const canon = canonicalizeFilenameJs(raw);
      const canonHit = canonMap.get(canon);
      if (canonHit !== undefined) {
        out[i * 2] = canonHit;
        out[i * 2 + 1] = canonHit === -2 ? 3 : 2;
        continue;
      }
      if (allowFilenameFallback) {
        const parsed = parseFilenameDateJs(raw);
        if (parsed.confidence > 0) {
          out[i * 2] = -3;
          out[i * 2 + 1] = 4;
          continue;
        }
      }
      out[i * 2] = -1;
      out[i * 2 + 1] = 0;
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // O(1) Fix Payload Index, Validation, Fingerprinting & Safe Checkpoints
  // -------------------------------------------------------------------------

  function buildItemIndex(rawItems) {
    const validItems = [];
    const byDedupKey = new Map();
    const byMediaKey = new Map();
    const byFilename = new Map();
    const byCanonical = new Map();
    let skippedInvalid = 0;
    let skippedDuplicate = 0;

    if (!Array.isArray(rawItems)) {
      return { items: validItems, byDedupKey, byMediaKey, byFilename, byCanonical, skippedInvalid: 0, skippedDuplicate: 0 };
    }

    for (let i = 0; i < rawItems.length; i += 1) {
      const r = rawItems[i];
      if (!Array.isArray(r) || typeof r[0] !== 'string' || !r[0].trim()) {
        skippedInvalid += 1;
        continue;
      }
      const dedupKey = r[0];
      const tsSec = normalizeTimestampSec(r[3]);
      if (!Number.isFinite(tsSec)) {
        skippedInvalid += 1;
        continue;
      }
      if (byDedupKey.has(dedupKey)) {
        skippedDuplicate += 1;
        continue;
      }

      const tzSec = normalizeTimezoneSec(r[4], false);
      const normalizedRow = [dedupKey, r[1] ?? '', String(r[2] ?? ''), tsSec, tzSec, r[5] ?? null, r[6] ?? fmtTs(tsSec, tzSec)];
      const idx = validItems.length;
      validItems.push(normalizedRow);
      byDedupKey.set(dedupKey, idx);

      if (typeof r[1] === 'string' && r[1]) {
        byMediaKey.set(r[1], idx);
      }
      const fname = basenameOf(normalizedRow[2]).trim().toLowerCase();
      if (fname && !byFilename.has(fname)) {
        byFilename.set(fname, idx);
      }
      const canon = canonicalizeFilenameJs(normalizedRow[2]);
      if (canon && !byCanonical.has(canon)) {
        byCanonical.set(canon, idx);
      }
    }

    return { items: validItems, byDedupKey, byMediaKey, byFilename, byCanonical, skippedInvalid, skippedDuplicate };
  }

  function computePayloadFingerprint(items, targetAccount = '') {
    let h = 0x811c9dc5;
    const mix = (str) => {
      for (let i = 0; i < str.length; i += 1) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
      }
    };
    mix(String(targetAccount || '').toLowerCase());
    mix('|' + String(items.length));
    if (items.length > 0) {
      mix('|' + String(items[0][0]) + '|' + String(items[0][3]));
      const mid = items[Math.floor(items.length / 2)];
      mix('|' + String(mid[0]) + '|' + String(mid[3]));
      const last = items[items.length - 1];
      mix('|' + String(last[0]) + '|' + String(last[3]));
    }
    return `${items.length}:${h.toString(16).padStart(8, '0')}`;
  }

  function verifyTargetAccount(targetAccount, currentEmail) {
    const expected = String(targetAccount || '').trim().toLowerCase();
    if (!expected) return { ok: true, reason: '' };
    const actual = String(currentEmail || '').trim().toLowerCase();
    // Fail-closed: if a targetAccount is specified, refuse to proceed when logged-in email is unknown/empty.
    if (!actual) {
      return { ok: false, reason: `BLOCKED: active Google Photos account unknown (expected ${expected})` };
    }
    if (actual !== expected) {
      return { ok: false, reason: `BLOCKED: wrong account (${actual} != ${expected})` };
    }
    return { ok: true, reason: '' };
  }

  function loadCheckpoint(storage, fingerprint, totalItems) {
    const empty = { nextIdx: 0, totalOk: 0, totalFail: 0, failedKeys: [], fingerprint };
    try {
      const raw = storage?.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.fingerprint === fingerprint) {
          const nextIdx = Number.isInteger(parsed.nextIdx) && parsed.nextIdx >= 0 && parsed.nextIdx <= totalItems
            ? parsed.nextIdx
            : 0;
          const totalOk = Number.isInteger(parsed.totalOk) && parsed.totalOk >= 0 ? parsed.totalOk : 0;
          const totalFail = Number.isInteger(parsed.totalFail) && parsed.totalFail >= 0 ? parsed.totalFail : 0;
          const failedKeys = Array.isArray(parsed.failedKeys)
            ? parsed.failedKeys.filter((k) => typeof k === 'string').slice(0, 5000)
            : [];
          return { nextIdx, totalOk, totalFail, failedKeys, fingerprint };
        }
      }
    } catch {
      // Corrupt or blocked storage: recover safely at index 0.
    }
    return empty;
  }

  function saveCheckpoint(storage, state) {
    try {
      storage?.setItem(STORAGE_KEY, JSON.stringify({
        version: 2,
        fingerprint: state.fingerprint,
        nextIdx: state.nextIdx,
        totalOk: state.totalOk,
        totalFail: state.totalFail,
        failedKeys: (state.failedKeys || []).slice(0, 5000),
        updatedAt: new Date().toISOString(),
      }));
      return true;
    } catch {
      return false;
    }
  }

  function clearCheckpoint(storage) {
    try {
      storage?.removeItem(STORAGE_KEY);
      storage?.removeItem(LEGACY_STORAGE_KEY);
      return true;
    } catch {
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Rate-Limit / Transient Error Backoff & Safe Batch Splitting
  // -------------------------------------------------------------------------

  function isTransientError(err) {
    if (!err) return false;
    const status = Number(err.status ?? err.statusCode ?? err.code);
    if (status === 429 || status === 408 || (status >= 500 && status <= 599)) return true;
    const msg = String(err.message || err);
    return /\b(429|408|500|502|503|504)\b|rate.?limit|too many requests|quota|timeout|timed out|network|failed to fetch|econnreset/i.test(msg);
  }

  function parseRetryAfterMs(err) {
    const raw = err?.retryAfter ?? err?.headers?.['retry-after'] ?? err?.headers?.get?.('retry-after');
    if (raw === null || raw === undefined || raw === '') return 0;
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs > 0) return Math.min(Math.round(secs * 1000), 60000);
    const ts = Date.parse(String(raw));
    if (Number.isFinite(ts)) {
      const delta = ts - Date.now();
      if (delta > 0) return Math.min(delta, 60000);
    }
    return 0;
  }

  function mapItemRow(r, flipTz = false) {
    return {
      dedupKey: r[0],
      timestampSec: normalizeTimestampSec(r[3]),
      timezoneSec: normalizeTimezoneSec(r[4], flipTz),
    };
  }

  async function sendBatchWithBackoff(api, rows, options = {}) {
    const flipTz = Boolean(options.flipTz);
    const maxRetries = options.maxRetries ?? 3;
    const baseDelayMs = options.baseDelayMs ?? 1000;
    const maxDelayMs = options.maxDelayMs ?? 30000;
    const sleepFn = options.sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const randomFn = options.randomFn || Math.random;
    const shouldStop = options.shouldStop || (() => false);
    const onLog = options.onLog || (() => {});

    if (!rows.length || shouldStop()) {
      return { ok: 0, fail: 0, failedKeys: [], aborted: shouldStop() };
    }

    const reqRows = rows.map((r) => mapItemRow(r, flipTz));
    let lastErr = null;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (shouldStop()) {
        return { ok: 0, fail: 0, failedKeys: [], aborted: true };
      }
      try {
        await api.setItemsTimestamp(reqRows);
        return { ok: rows.length, fail: 0, failedKeys: [], aborted: false };
      } catch (err) {
        lastErr = err;
        if (!isTransientError(err) || attempt === maxRetries) {
          break;
        }
        const retryAfter = parseRetryAfterMs(err);
        const expDelay = Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
        const jitter = Math.round(expDelay * 0.25 * randomFn());
        const waitMs = Math.max(retryAfter, expDelay + jitter);
        onLog(`Transient error (batch=${rows.length}, attempt ${attempt + 1}/${maxRetries}): ${err?.message || err} — backing off ${waitMs}ms`);
        await sleepFn(waitMs);
      }
    }

    if (rows.length === 1) {
      onLog(`SKIP ${rows[0][2] || rows[0][0]}: ${lastErr?.message || lastErr}`);
      return { ok: 0, fail: 1, failedKeys: [rows[0][0]], aborted: false };
    }

    if (shouldStop()) {
      return { ok: 0, fail: 0, failedKeys: [], aborted: true };
    }

    onLog(`Batch(${rows.length}) failed after retries, bisecting to isolate bad item...`);
    await sleepFn(Math.min(baseDelayMs, 1000));
    const mid = Math.floor(rows.length / 2);
    const left = await sendBatchWithBackoff(api, rows.slice(0, mid), options);
    if (left.aborted || shouldStop()) {
      return { ok: left.ok, fail: left.fail, failedKeys: left.failedKeys, aborted: true };
    }
    await sleepFn(Math.min(Math.floor(baseDelayMs / 2), 500));
    const right = await sendBatchWithBackoff(api, rows.slice(mid), options);
    return {
      ok: left.ok + right.ok,
      fail: left.fail + right.fail,
      failedKeys: [...left.failedKeys, ...right.failedKeys],
      aborted: right.aborted,
    };
  }

  // Expose pure testable core for Node test suites, benchmarks, and optional WASM registration.
  const coreApi = {
    STORAGE_KEY,
    BATCH_SIZE,
    DELAY_MS,
    registerWasmMatcher,
    getMatcherBackend,
    isLeapYear,
    daysInMonth,
    validateGregorianDate,
    civilToUnixSec,
    normalizeTimestampSec,
    normalizeTimezoneSec,
    normalizeTimestampsAndTzBatch,
    normalizeE7CoordsBatch,
    formatTzOffset,
    fmtTs,
    parseFilenameDateJs,
    parseFilenameDateBatch,
    canonicalizeFilenameJs,
    canonicalizeFilename,
    matchDateBatch,
    buildItemIndex,
    computePayloadFingerprint,
    verifyTargetAccount,
    loadCheckpoint,
    saveCheckpoint,
    clearCheckpoint,
    isTransientError,
    parseRetryAfterMs,
    mapItemRow,
    sendBatchWithBackoff,
  };

  globalScope.__GPTK_DATE_RESTORER__ = coreApi;

  // -------------------------------------------------------------------------
  // Browser Userscript UI (100% CSP & Trusted-Types Safe — Zero HTML string sinks)
  // -------------------------------------------------------------------------

  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return;
  }

  let payload = null;
  let itemIndex = null;
  let payloadFingerprint = '';
  let running = false;
  let stopRequested = false;
  let armed = false;
  let wakeLock = null;
  let statusTimer = null;
  let lastFailedKeys = [];
  const logLines = [];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const getApi = () => window.gptkApi;
  const getEmail = () => window.WIZ_global_data?.oPEP7c || '';

  function el(tag, styles, text) {
    const node = document.createElement(tag);
    if (styles) Object.assign(node.style, styles);
    if (text != null) node.textContent = String(text);
    return node;
  }

  function buildUI() {
    if (!document.body || document.getElementById('gptk-restorer-box')) return;

    const box = el('div', {
      position: 'fixed',
      top: '64px',
      left: '12px',
      right: '12px',
      maxWidth: '500px',
      zIndex: '2147483647',
      background: '#111827',
      color: '#f9fafb',
      border: '2px solid #3b82f6',
      borderRadius: '12px',
      padding: '12px',
      font: '13px/1.4 system-ui,sans-serif',
      boxShadow: '0 8px 30px rgba(0,0,0,.65)',
    });
    box.id = 'gptk-restorer-box';

    const hdr = el('div', {
      display: 'flex',
      justifyContent: 'space-between',
      alignItems: 'center',
      marginBottom: '8px',
    });
    hdr.appendChild(el('strong', null, 'Date Restorer (GPTK v2.0)'));
    const btnMin = el('button', {
      background: '#374151',
      color: '#fff',
      border: '0',
      borderRadius: '6px',
      padding: '6px 10px',
      cursor: 'pointer',
    }, 'Hide Restorer');
    btnMin.type = 'button';
    hdr.appendChild(btnMin);
    box.appendChild(hdr);

    const body = el('div');
    box.appendChild(body);

    const acctEl = el('div', { color: '#9ca3af', marginBottom: '8px' }, 'Checking account & gptkApi...');
    body.appendChild(acctEl);

    const row = el('div', { display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '8px' });
    const btnBase = { color: '#fff', border: '0', padding: '8px 12px', borderRadius: '8px', cursor: 'pointer', fontWeight: '600' };
    const btnLoad = el('button', { ...btnBase, background: '#2563eb' }, 'Load JSON');
    btnLoad.type = 'button';

    const inpFile = el('input', { display: 'none' });
    inpFile.type = 'file';
    inpFile.accept = '.json,application/json,*/*';

    const btnTest = el('button', { ...btnBase, background: '#059669', opacity: '.5' }, 'Test 1 Item');
    const btnRun = el('button', { ...btnBase, background: '#d97706', opacity: '.5' }, 'Run All');
    const btnStop = el('button', { ...btnBase, background: '#dc2626', opacity: '.5' }, 'Stop');
    const btnReset = el('button', { ...btnBase, background: '#4b5563', fontWeight: '400' }, 'Reset');
    for (const b of [btnTest, btnRun, btnStop, btnReset]) b.type = 'button';
    btnTest.disabled = btnRun.disabled = btnStop.disabled = true;

    row.append(btnLoad, inpFile, btnTest, btnRun, btnStop, btnReset);
    body.appendChild(row);

    const tzLbl = el('label', { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '8px', color: '#d1d5db', fontSize: '12px' });
    const chkFlip = el('input');
    chkFlip.type = 'checkbox';
    tzLbl.append(chkFlip, document.createTextNode('Flip timezone sign'));
    body.appendChild(tzLbl);

    const progEl = el('div', { fontWeight: '600', color: '#93c5fd', marginBottom: '6px' }, 'No JSON loaded yet.');
    body.appendChild(progEl);

    const logEl = el('pre', {
      margin: '0',
      maxHeight: '200px',
      overflow: 'auto',
      background: '#030712',
      color: '#e5e7eb',
      padding: '8px',
      borderRadius: '8px',
      font: '11px/1.35 monospace',
      whiteSpace: 'pre-wrap',
    });
    body.appendChild(logEl);

    document.body.prepend(box);

    const log = (msg) => {
      logLines.push(`[${new Date().toTimeString().slice(0, 8)}] ${msg}`);
      if (logLines.length > 20) logLines.splice(0, logLines.length - 20);
      logEl.textContent = logLines.join('\n');
      logEl.scrollTop = logEl.scrollHeight;
    };

    const refreshStatus = () => {
      if (body.style.display === 'none') return;
      const email = getEmail();
      const hasApi = typeof getApi()?.setItemsTimestamp === 'function';
      acctEl.textContent = `Account: ${email || 'unknown'} | gptkApi: ${hasApi ? 'READY' : 'waiting...'} | engine: ${getMatcherBackend()}`;
      acctEl.style.color = hasApi ? '#86efac' : '#fca5a5';
    };
    refreshStatus();
    statusTimer = window.setInterval(refreshStatus, 2000);
    window.addEventListener('pagehide', () => {
      if (statusTimer !== null) {
        window.clearInterval(statusTimer);
        statusTimer = null;
      }
    }, { once: true });

    btnMin.addEventListener('click', () => {
      const hidden = body.style.display === 'none';
      body.style.display = hidden ? '' : 'none';
      btnMin.textContent = hidden ? 'Hide Restorer' : 'Show Restorer';
      if (hidden) refreshStatus();
    });

    const setBtns = () => {
      const ready = Boolean(payload && itemIndex && itemIndex.items.length > 0) && !running;
      btnTest.disabled = !ready; btnTest.style.opacity = ready ? '1' : '.5';
      btnRun.disabled = !ready; btnRun.style.opacity = ready ? '1' : '.5';
      btnStop.disabled = !running; btnStop.style.opacity = running ? '1' : '.5';
      if (payload && itemIndex) {
        const total = itemIndex.items.length;
        const ckpt = loadCheckpoint(window.localStorage, payloadFingerprint, total);
        if (armed) {
          btnRun.textContent = `CONFIRM RUN (${total - ckpt.nextIdx})`;
          btnRun.style.background = '#16a34a';
        } else {
          btnRun.style.background = '#d97706';
          btnRun.textContent = ckpt.nextIdx > 0 && ckpt.nextIdx < total
            ? `Resume (${ckpt.nextIdx}/${total})`
            : `Run All (${total})`;
        }
      }
    };

    btnLoad.addEventListener('click', () => inpFile.click());

    inpFile.addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      inpFile.value = '';
      if (!f) return;
      try {
        const data = JSON.parse(await f.text());
        if (!data || !Array.isArray(data.items) || !data.items.length) {
          throw new Error('Invalid JSON structure (expected non-empty items array)');
        }
        const acctCheck = verifyTargetAccount(data.targetAccount, getEmail());
        if (!acctCheck.ok) {
          progEl.textContent = acctCheck.reason;
          log(acctCheck.reason);
          return;
        }
        const indexed = buildItemIndex(data.items);
        if (!indexed.items.length) {
          throw new Error('No valid items with dedupKey and timestamp found in JSON');
        }
        payload = data;
        itemIndex = indexed;
        payloadFingerprint = computePayloadFingerprint(indexed.items, data.targetAccount);
        armed = false;
        const ckpt = loadCheckpoint(window.localStorage, payloadFingerprint, indexed.items.length);
        progEl.textContent = `Loaded ${indexed.items.length.toLocaleString()} fixes (skipped dup=${indexed.skippedDuplicate}, invalid=${indexed.skippedInvalid}, saved=${ckpt.nextIdx})`;
        log(`Loaded ${f.name}: ${indexed.items.length} indexed items. Ready to Test 1 Item.`);
        setBtns();
      } catch (err) {
        log(`Load error: ${err?.message || err}`);
      }
    });

    btnTest.addEventListener('click', async () => {
      const api = getApi();
      if (!api?.setItemsTimestamp) return log('ERROR: window.gptkApi not ready. Reload page.');
      const acctCheck = verifyTargetAccount(payload?.targetAccount, getEmail());
      if (!acctCheck.ok) return log(acctCheck.reason);
      const r = itemIndex.items[0];
      running = true; armed = false; setBtns();
      try {
        log(`TEST: ${r[2]} | target=${r[6]}`);
        const before = await api.getItemInfo(r[1]);
        log(`BEFORE: ts=${before?.timestamp} tz=${before?.timezoneOffset} -> ${fmtTs(before?.timestamp, before?.timezoneOffset)}`);
        const req = mapItemRow(r, chkFlip.checked);
        const res = await api.setItemsTimestamp([req]);
        log(`SENT: ${JSON.stringify(req)} | RES=${JSON.stringify(res)}`);
        await sleep(1000);
        const after = await api.getItemInfo(r[1]);
        log(`AFTER: ts=${after?.timestamp} tz=${after?.timezoneOffset} -> ${fmtTs(after?.timestamp, after?.timezoneOffset)}`);
        log('TEST_COMPLETE');
      } catch (err) {
        log(`TEST ERROR: ${err?.message || err}`);
      } finally {
        running = false; setBtns();
      }
    });

    btnRun.addEventListener('click', async () => {
      const api = getApi();
      if (!api?.setItemsTimestamp) return log('ERROR: window.gptkApi not ready.');
      const acctCheck = verifyTargetAccount(payload?.targetAccount, getEmail());
      if (!acctCheck.ok) return log(acctCheck.reason);

      if (!armed) {
        armed = true;
        setBtns();
        log('Tap CONFIRM RUN to start batch update.');
        return;
      }
      armed = false;

      const items = itemIndex.items;
      const ckpt = loadCheckpoint(window.localStorage, payloadFingerprint, items.length);
      let idx = ckpt.nextIdx >= items.length ? 0 : ckpt.nextIdx;
      let totalOk = idx === 0 ? 0 : ckpt.totalOk;
      let totalFail = idx === 0 ? 0 : ckpt.totalFail;
      lastFailedKeys = idx === 0 ? [] : ckpt.failedKeys.slice();

      running = true; stopRequested = false; setBtns();
      try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
      const t0 = Date.now();
      log(`RUNNING from ${idx}/${items.length}...`);

      while (idx < items.length && !stopRequested) {
        const slice = items.slice(idx, idx + BATCH_SIZE);
        const res = await sendBatchWithBackoff(api, slice, {
          flipTz: chkFlip.checked,
          shouldStop: () => stopRequested,
          onLog: log,
        });
        totalOk += res.ok;
        totalFail += res.fail;
        if (res.failedKeys.length) lastFailedKeys.push(...res.failedKeys);
        if (!res.aborted) {
          idx += slice.length;
        }
        saveCheckpoint(window.localStorage, {
          fingerprint: payloadFingerprint,
          nextIdx: idx,
          totalOk,
          totalFail,
          failedKeys: lastFailedKeys,
        });
        const pct = ((idx / items.length) * 100).toFixed(1);
        const elapsed = ((Date.now() - t0) / 1000).toFixed(0);
        progEl.textContent = `${idx.toLocaleString()} / ${items.length.toLocaleString()} (${pct}%) | ok=${totalOk}, fail=${totalFail} | ${elapsed}s`;
        if (idx % 500 === 0 || idx === items.length) {
          log(`Checkpoint: ${idx}/${items.length} (${pct}%) ok=${totalOk} fail=${totalFail}`);
        }
        if (idx < items.length && !stopRequested) await sleep(DELAY_MS);
      }

      try { await wakeLock?.release(); } catch {}
      log(stopRequested ? `PAUSED at ${idx}/${items.length}.` : `ALL_DONE ok=${totalOk} fail=${totalFail}`);
      running = false; setBtns();
    });

    btnStop.addEventListener('click', () => {
      stopRequested = true;
      armed = false;
      log('Stopping...');
      setBtns();
    });

    btnReset.addEventListener('click', () => {
      clearCheckpoint(window.localStorage);
      armed = false;
      lastFailedKeys = [];
      log('Progress reset to 0.');
      setBtns();
    });
  }

  if (typeof setTimeout === 'function' && document.body) {
    setTimeout(buildUI, 1500);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
