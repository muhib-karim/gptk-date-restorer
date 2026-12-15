import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  registerWasmMatcher,
  parseFilenameDateBatch,
  matchDateBatch,
  normalizeTimestampsAndTzBatch,
  normalizeE7CoordsBatch,
} from '../src/date-matcher.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const wasmMod = require(path.join(root, 'rust/date-matcher-wasm/pkg-node/date_matcher_wasm.js'));

// Legacy BEFORE regex + Date.UTC filename date parser
const RE_SEP = /(\d{4})[-_.](\d{2})[-_.](\d{2})(?:[-_. T](\d{2})[-_.:](\d{2})[-_.:](\d{2}))?/;
const RE_COMPACT = /(\d{4})(\d{2})(\d{2})(?:[-_. T](\d{2})(\d{2})(\d{2})(?:\d{3})?)?/;
function legacyParseFilenameDate(name) {
  const base = name.split(/[/\\]/).pop();
  let m = RE_SEP.exec(base);
  if (m) {
    const y = +m[1], mo = +m[2], d = +m[3], hh = +(m[4] || 12), mi = +(m[5] || 0), ss = +(m[6] || 0);
    const dt = new Date(Date.UTC(y, mo - 1, d, hh, mi, ss));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) {
      return dt.getTime() / 1000;
    }
  }
  m = RE_COMPACT.exec(base);
  if (m) {
    const y = +m[1], mo = +m[2], d = +m[3], hh = +(m[4] || 12), mi = +(m[5] || 0), ss = +(m[6] || 0);
    const dt = new Date(Date.UTC(y, mo - 1, d, hh, mi, ss));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) {
      return dt.getTime() / 1000;
    }
  }
  return NaN;
}

// Legacy BEFORE O(N*M) linear lookup matcher
function legacyLinearMatch(libNames, fixNames, limitLib) {
  const lowerFixes = fixNames.map((f) => f.toLowerCase());
  const out = new Int32Array(limitLib);
  for (let i = 0; i < limitLib; i += 1) {
    const target = libNames[i].toLowerCase();
    let hit = -1;
    for (let j = 0; j < lowerFixes.length; j += 1) {
      if (lowerFixes[j] === target) { hit = j; break; }
    }
    out[i] = hit;
  }
  return out;
}

function medianMs(iters, fn) {
  const times = [];
  for (let i = 0; i < iters; i += 1) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}

// Build 100,000 realistic camera/Pixel/WhatsApp/Screenshot filenames
const N_PARSE = 100_000;
const parseNames = new Array(N_PARSE);
for (let i = 0; i < N_PARSE; i += 1) {
  const yr = 2016 + (i % 10);
  const mo = String((i % 12) + 1).padStart(2, '0');
  const dy = String((i % 28) + 1).padStart(2, '0');
  const hh = String(i % 24).padStart(2, '0');
  const mm = String((i * 7) % 60).padStart(2, '0');
  const ss = String((i * 13) % 60).padStart(2, '0');
  const kind = i % 5;
  if (kind === 0) parseNames[i] = `IMG_${yr}${mo}${dy}_${hh}${mm}${ss}.jpg`;
  else if (kind === 1) parseNames[i] = `PXL_${yr}${mo}${dy}_${hh}${mm}${ss}123.MP.jpg`;
  else if (kind === 2) parseNames[i] = `Screenshot_${yr}-${mo}-${dy}-${hh}-${mm}-${ss}.png`;
  else if (kind === 3) parseNames[i] = `VID-${yr}${mo}${dy}-WA${String(i % 9999).padStart(4, '0')}.mp4`;
  else parseNames[i] = `scan_archive_${i}.heic`;
}

// Build 50,000 library items & 50,000 Takeout/EXIF fix entries (mix of exact, -edited, (1), collisions, fallback)
const N_MATCH = 50_000;
const libNames = new Array(N_MATCH);
const fixNames = new Array(N_MATCH);
const fixTs = new Float64Array(N_MATCH);
for (let i = 0; i < N_MATCH; i += 1) {
  const base = `IMG_202402${String((i % 28) + 1).padStart(2, '0')}_${String(i).padStart(6, '0')}`;
  fixNames[i] = `${base}.jpg`;
  fixTs[i] = 1700000000 + i * 60;
  const mod = i % 4;
  if (mod === 0) libNames[i] = `${base}.jpg`;
  else if (mod === 1) libNames[i] = `${base}-edited (1).jpg`;
  else if (mod === 2) libNames[i] = `${base}-bearbeitet.jpg`;
  else libNames[i] = `PXL_20240615_${String(i % 24).padStart(2, '0')}${String(i % 60).padStart(2, '0')}12.jpg`;
}

// 100,000 timestamp + tz + E7 GPS rows
const N_NORM = 100_000;
const tsArr = new Float64Array(N_NORM);
const tzArr = new Float64Array(N_NORM);
const latE7 = new Int32Array(N_NORM);
const lonE7 = new Int32Array(N_NORM);
for (let i = 0; i < N_NORM; i += 1) {
  tsArr[i] = i % 10 === 0 ? -(157766400000 + i * 1000) : (1700000000000 + i * 1000);
  tzArr[i] = ((i % 25) - 12) * 3600;
  latE7[i] = i % 20 === 0 ? 0 : Math.round(((i % 160) - 80 + 0.123456) * 1e7);
  lonE7[i] = i % 20 === 0 ? 0 : Math.round(((i % 340) - 170 + 0.654321) * 1e7);
}

console.log(`gptk-date-restorer Benchmark (Node ${process.version})`);

// Verify 100% parity BEFORE benchmarking
registerWasmMatcher(null);
const jsParseCheck = parseFilenameDateBatch(parseNames.slice(0, 2000));
const jsMatchCheck = matchDateBatch(libNames, fixNames, fixTs);
const jsNormCheck = normalizeTimestampsAndTzBatch(tsArr, tzArr, true);
const jsGeoCheck = normalizeE7CoordsBatch(latE7, lonE7);

registerWasmMatcher(wasmMod);
const wasmParseCheck = parseFilenameDateBatch(parseNames.slice(0, 2000));
const wasmMatchCheck = matchDateBatch(libNames, fixNames, fixTs);
const wasmNormCheck = normalizeTimestampsAndTzBatch(tsArr, tzArr, true);
const wasmGeoCheck = normalizeE7CoordsBatch(latE7, lonE7);
registerWasmMatcher(null);

for (let i = 0; i < jsParseCheck.length; i += 1) {
  if (Number.isNaN(jsParseCheck[i]) ? !Number.isNaN(wasmParseCheck[i]) : jsParseCheck[i] !== wasmParseCheck[i]) {
    throw new Error(`parseFilenameDateBatch parity mismatch at ${i}`);
  }
}
for (let i = 0; i < jsMatchCheck.length; i += 1) {
  if (jsMatchCheck[i] !== wasmMatchCheck[i]) {
    throw new Error(`matchDateBatch parity mismatch at ${i}: js=${jsMatchCheck[i]} wasm=${wasmMatchCheck[i]}`);
  }
}
for (let i = 0; i < jsNormCheck.length; i += 1) {
  if (Number.isNaN(jsNormCheck[i]) ? !Number.isNaN(wasmNormCheck[i]) : jsNormCheck[i] !== wasmNormCheck[i]) {
    throw new Error(`normalizeTimestampsAndTzBatch parity mismatch at ${i}`);
  }
}
for (let i = 0; i < jsGeoCheck.length; i += 1) {
  if (Number.isNaN(jsGeoCheck[i]) ? !Number.isNaN(wasmGeoCheck[i]) : Math.abs(jsGeoCheck[i] - wasmGeoCheck[i]) > 1e-12) {
    throw new Error(`normalizeE7CoordsBatch parity mismatch at ${i}`);
  }
}

// 1. Batch Filename Date Parsing (100,000 filenames)
const parseBeforeMs = medianMs(3, () => {
  let ok = 0;
  for (let i = 0; i < N_PARSE; i += 1) {
    if (Number.isFinite(legacyParseFilenameDate(parseNames[i]))) ok += 1;
  }
  if (ok === 0) throw new Error('empty');
});
registerWasmMatcher(null);
const parsePureJsMs = medianMs(3, () => {
  const out = parseFilenameDateBatch(parseNames);
  if (out.length !== N_PARSE * 2) throw new Error('bad len');
});
registerWasmMatcher(wasmMod);
const parseWasmMs = medianMs(3, () => {
  const out = parseFilenameDateBatch(parseNames);
  if (out.length !== N_PARSE * 2) throw new Error('bad len');
});
registerWasmMatcher(null);

// 2. O(1) Library-to-Fix Matching (50,000 × 50,000)
// Measure linear O(N*M) scan on 250 items against all 50,000 fixes and extrapolate to 50,000 items
const tLin0 = performance.now();
legacyLinearMatch(libNames, fixNames, 250);
const lin250Ms = performance.now() - tLin0;
const matchBeforeEstMs = lin250Ms * (N_MATCH / 250);

registerWasmMatcher(null);
const matchPureJsMs = medianMs(3, () => {
  const out = matchDateBatch(libNames, fixNames, fixTs);
  if (out.length !== N_MATCH * 2) throw new Error('bad len');
});
registerWasmMatcher(wasmMod);
const matchWasmMs = medianMs(3, () => {
  const out = matchDateBatch(libNames, fixNames, fixTs);
  if (out.length !== N_MATCH * 2) throw new Error('bad len');
});
registerWasmMatcher(null);

// 3. Batch Timestamp/TZ + E7 GPS Normalization (100,000 rows)
const normBeforeMs = medianMs(5, () => {
  const out = new Array(N_NORM);
  for (let i = 0; i < N_NORM; i += 1) {
    const ms = Math.abs(tsArr[i]) > 1e11 ? tsArr[i] : tsArr[i] * 1000;
    const d = new Date(ms);
    out[i] = { ts: Math.trunc(d.getTime() / 1000), tz: -tzArr[i], lat: latE7[i] / 1e7, lon: lonE7[i] / 1e7 };
  }
  if (!out[0]) throw new Error('empty');
});
registerWasmMatcher(null);
const normPureJsMs = medianMs(5, () => {
  const a = normalizeTimestampsAndTzBatch(tsArr, tzArr, true);
  const b = normalizeE7CoordsBatch(latE7, lonE7);
  if (a.length + b.length === 0) throw new Error('empty');
});
registerWasmMatcher(wasmMod);
const normWasmMs = medianMs(5, () => {
  const a = normalizeTimestampsAndTzBatch(tsArr, tzArr, true);
  const b = normalizeE7CoordsBatch(latE7, lonE7);
  if (a.length + b.length === 0) throw new Error('empty');
});
registerWasmMatcher(null);

const results = {
  nodeVersion: process.version,
  platform: `${process.platform}-${process.arch}`,
  workloads: { parseFilenames: N_PARSE, matchPairs: N_MATCH, normalizeRows: N_NORM },
  benchmarks: {
    filenameDateParse100k: {
      beforeRegexDateUtcMs: Number(parseBeforeMs.toFixed(2)),
      afterPureJsMs: Number(parsePureJsMs.toFixed(2)),
      afterRustWasmMs: Number(parseWasmMs.toFixed(2)),
      speedupPureJsVsBefore: Number((parseBeforeMs / parsePureJsMs).toFixed(2)),
      speedupRustWasmVsBefore: Number((parseBeforeMs / parseWasmMs).toFixed(2)),
      speedupRustWasmVsPureJs: Number((parsePureJsMs / parseWasmMs).toFixed(2)),
    },
    batchMatch50kBy50k: {
      beforeLinearScanEstMs: Number(matchBeforeEstMs.toFixed(2)),
      beforeLinear250SampleMs: Number(lin250Ms.toFixed(2)),
      afterPureJsIndexMs: Number(matchPureJsMs.toFixed(2)),
      afterRustWasmIndexMs: Number(matchWasmMs.toFixed(2)),
      speedupPureJsVsBefore: Number((matchBeforeEstMs / matchPureJsMs).toFixed(1)),
      speedupRustWasmVsBefore: Number((matchBeforeEstMs / matchWasmMs).toFixed(1)),
      speedupRustWasmVsPureJs: Number((matchPureJsMs / matchWasmMs).toFixed(2)),
    },
    normalizeTsTzE7_100k: {
      beforeDateObjectsMs: Number(normBeforeMs.toFixed(2)),
      afterPureJsTypedMs: Number(normPureJsMs.toFixed(2)),
      afterRustWasmMs: Number(normWasmMs.toFixed(2)),
      speedupPureJsVsBefore: Number((normBeforeMs / normPureJsMs).toFixed(2)),
      speedupRustWasmVsBefore: Number((normBeforeMs / normWasmMs).toFixed(2)),
      speedupRustWasmVsPureJs: Number((normPureJsMs / normWasmMs).toFixed(2)),
    },
  },
};

writeFileSync(path.join(root, 'benchmarks/results-rust-accel.json'), JSON.stringify(results, null, 2) + '\n');
console.log(JSON.stringify(results, null, 2));
