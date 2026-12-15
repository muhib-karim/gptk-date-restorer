import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  registerWasmMatcher,
  getMatcherBackend,
  validateGregorianDate,
  civilToUnixSec,
  normalizeTimestampSec,
  normalizeTimezoneSec,
  normalizeTimestampsAndTzBatch,
  normalizeE7CoordsBatch,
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
  sendBatchWithBackoff,
} from '../src/date-matcher.mjs';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wasmEntry = path.join(root, 'rust/date-matcher-wasm/pkg-node/date_matcher_wasm.js');

const DISABLE_WASM = process.env.GPTK_DISABLE_WASM === '1';
const REQUIRE_WASM = process.env.GPTK_REQUIRE_WASM === '1';

let wasmMod = null;
if (!DISABLE_WASM && existsSync(wasmEntry)) {
  wasmMod = require(wasmEntry);
}
if (REQUIRE_WASM && !wasmMod) {
  throw new Error(`GPTK_REQUIRE_WASM=1 set, but WASM package not found at ${wasmEntry}`);
}

function withBackend(mod, fn) {
  registerWasmMatcher(mod);
  try {
    return fn();
  } finally {
    registerWasmMatcher(null);
  }
}

test('userscript metadata and strict CSP / Trusted-Types compliance (zero innerHTML/eval/cssText)', () => {
  const src = readFileSync(path.join(root, 'gptk_date_restorer.user.js'), 'utf8');
  assert.match(src, /\/\/ ==UserScript==/);
  assert.match(src, /\/\/ @match\s+https:\/\/photos\.google\.com\/\*/);
  assert.match(src, /\/\/ @grant\s+none/);
  for (const forbidden of [
    /\binnerHTML\b/,
    /\bouterHTML\b/,
    /\binsertAdjacentHTML\b/,
    /\bdocument\.write\b/,
    /\beval\s*\(/,
    /\bnew\s+Function\s*\(/,
    /\.cssText\s*=/,
    /\.onclick\s*=/,
  ]) {
    assert.equal(forbidden.test(src), false, `Forbidden CSP/Trusted-Types sink found: ${forbidden}`);
  }
});

test('Gregorian leap years, pre-1970 negative timestamps, DST/sub-hour timezones, and E7 GPS (dual-mode parity)', () => {
  const active = DISABLE_WASM ? null : wasmMod;
  withBackend(active, () => {
    assert.equal(getMatcherBackend(), active ? 'rust-wasm' : 'pure-js');
    assert.equal(validateGregorianDate(2024, 2, 29, 14, 30, 0), true);
    assert.equal(validateGregorianDate(2000, 2, 29, 0, 0, 0), true);
    assert.equal(validateGregorianDate(2023, 2, 29, 12, 0, 0), false);
    assert.equal(validateGregorianDate(1900, 2, 29, 12, 0, 0), false);

    // Pre-1970 negative timestamps (both sec and ms) + invalid NaN + out-of-range
    assert.equal(normalizeTimestampSec(-157766400000), -157766400);
    assert.equal(normalizeTimestampSec(-157766400), -157766400);
    assert.ok(Number.isNaN(normalizeTimestampSec(NaN)));
    assert.ok(Number.isNaN(normalizeTimestampSec(9e15)));

    // Sub-hour & DST timezones (+05:30 IST, +05:45 NPT, -03:30 NST, -04:00 EDT)
    assert.equal(fmtTs(1709217022, 19800), '2024-02-29T20:00:22 (UTC 2024-02-29T14:30:22Z, tz +05:30)');
    assert.equal(fmtTs(1709217022, 20700), '2024-02-29T20:15:22 (UTC 2024-02-29T14:30:22Z, tz +05:45)');
    assert.equal(fmtTs(-157766400000, -14400), '1964-12-31T20:00:00 (UTC 1965-01-01T00:00:00Z, tz -04:00)');
    assert.equal(fmtTs(NaN, 0), 'invalid');
    assert.equal(normalizeTimezoneSec(19800000, true), -19800);
    assert.equal(normalizeTimezoneSec(99999999, false), 0); // out-of-range ms (> +14h)
    assert.equal(normalizeTimezoneSec(99999, false), 0);
  });

  if (wasmMod) {
    const tsIn = new Float64Array([1709217022, 1709217022000, -157766400, -157766400000, NaN, 9e15]);
    const tzIn = new Float64Array([19800, 19800000, -12600, 99999, NaN, 0]);
    for (const flip of [false, true]) {
      const jsOut = withBackend(null, () => normalizeTimestampsAndTzBatch(tsIn, tzIn, flip));
      const wasmOut = withBackend(wasmMod, () => normalizeTimestampsAndTzBatch(tsIn, tzIn, flip));
      assert.equal(wasmOut.length, jsOut.length);
      for (let i = 0; i < jsOut.length; i += 1) {
        if (Number.isNaN(jsOut[i])) assert.ok(Number.isNaN(wasmOut[i]));
        else assert.equal(wasmOut[i], jsOut[i], `ts/tz mismatch at ${i} flip=${flip}`);
      }
    }

    const latE7 = new Int32Array([377749295, 0, 950000000, -338688197]);
    const lonE7 = new Int32Array([-1224194155, 0, 100, 1512092955]);
    const jsGeo = withBackend(null, () => normalizeE7CoordsBatch(latE7, lonE7));
    const wasmGeo = withBackend(wasmMod, () => normalizeE7CoordsBatch(latE7, lonE7));
    for (let i = 0; i < jsGeo.length; i += 1) {
      if (Number.isNaN(jsGeo[i])) assert.ok(Number.isNaN(wasmGeo[i]));
      else assert.ok(Math.abs(wasmGeo[i] - jsGeo[i]) < 1e-12);
    }
  }
});

test('batch filename date parsing, canonicalization, and O(1) matching with collision detection (dual-mode parity)', () => {
  const filenames = [
    'IMG_20240229_143022.jpg',
    'IMG_20230229_143022.jpg', // invalid non-leap Feb 29
    'PXL_20240615_183045123.MP.jpg',
    'VID-20230812-WA0004.mp4',
    'Screenshot_2022-11-03-09-15-42.png',
    '2021-07-04 12.30.00.heic',
    '20200101000000_cam.jpg',
    'IMG_20240229_143022-edited (1).jpg',
    'Album/Sub/Photo-bearbeitet.jpg.supplemental-metadata.json',
    'vacation-modifié (2).HEIC',
    'random_no_date.png',
  ];

  const active = DISABLE_WASM ? null : wasmMod;
  withBackend(active, () => {
    const parsed = parseFilenameDateBatch(filenames);
    assert.equal(parsed[0], civilToUnixSec(2024, 2, 29, 14, 30, 22));
    assert.equal(parsed[1], 2);
    assert.ok(Number.isNaN(parsed[2])); // 2023-02-29 rejected
    assert.equal(parsed[3], 0);
    assert.equal(parsed[4], civilToUnixSec(2024, 6, 15, 18, 30, 45));
    assert.equal(parsed[5], 2);
    assert.equal(parsed[6], civilToUnixSec(2023, 8, 12, 12, 0, 0));
    assert.equal(parsed[7], 1);
    assert.equal(parsed[8], civilToUnixSec(2022, 11, 3, 9, 15, 42));
    assert.equal(parsed[9], 2);

    assert.equal(canonicalizeFilename('IMG_20240229_143022-edited (1).jpg'), 'img_20240229_143022');
    assert.equal(canonicalizeFilename('Album/Sub/Photo-bearbeitet.jpg.supplemental-metadata.json'), 'photo');
    assert.equal(canonicalizeFilename('vacation-modifié (2).HEIC'), 'vacation');
  });

  const lib = [
    'IMG_20240229_143022.jpg',
    'IMG_20240229_143022-edited (1).jpg',
    'DUP_PHOTO.jpg',
    'Screenshot_2022-11-03-09-15-42.png',
    'unknown_scan.jpg',
  ];
  const fixes = ['IMG_20240229_143022.jpg', 'DUP_PHOTO.jpg', 'DUP_PHOTO.jpg'];
  const fixTs = [1709217022, 1600000000, 1700000000];

  const jsMatch = withBackend(null, () => Array.from(matchDateBatch(lib, fixes, fixTs, { toleranceSec: 2, allowFilenameFallback: true })));
  assert.deepEqual(jsMatch, [0, 1, 0, 2, -2, 3, -3, 4, -1, 0]);

  if (wasmMod) {
    const jsParsed = withBackend(null, () => parseFilenameDateBatch(filenames));
    const wasmParsed = withBackend(wasmMod, () => parseFilenameDateBatch(filenames));
    for (let i = 0; i < jsParsed.length; i += 1) {
      if (Number.isNaN(jsParsed[i])) assert.ok(Number.isNaN(wasmParsed[i]));
      else assert.equal(wasmParsed[i], jsParsed[i], `parseFilenameDate parity mismatch at ${i}`);
    }
    for (const f of filenames) {
      assert.equal(wasmMod.canonicalize_filename(f), canonicalizeFilenameJs(f), `canonicalize parity for ${f}`);
    }
    const wasmMatch = withBackend(wasmMod, () => Array.from(matchDateBatch(lib, fixes, fixTs, { toleranceSec: 2, allowFilenameFallback: true })));
    assert.deepEqual(wasmMatch, jsMatch);
  }
});

test('O(1) item index deduplicates, validates rows, and provides constant-time lookup', () => {
  const rows = [
    ['dk1', 'mk1', 'IMG_20240229_143022.jpg', 1709217022, 19800],
    ['dk1', 'mk1_dup', 'IMG_20240229_143022.jpg', 1709217022, 19800], // duplicate dedupKey
    ['', 'mk_bad', 'bad.jpg', 1709217022, 0], // empty dedupKey
    ['dk_nan', 'mk_nan', 'nan.jpg', NaN, 0], // invalid ts
    ['dk2', 'mk2', 'Album/Photo-edited (1).jpg', -157766400000, -14400], // pre-1970 ms
  ];
  const idx = buildItemIndex(rows);
  assert.equal(idx.items.length, 2);
  assert.equal(idx.skippedDuplicate, 1);
  assert.equal(idx.skippedInvalid, 2);
  assert.equal(idx.byDedupKey.get('dk1'), 0);
  assert.equal(idx.byMediaKey.get('mk2'), 1);
  assert.equal(idx.byFilename.get('img_20240229_143022.jpg'), 0);
  assert.equal(idx.byCanonical.get('photo'), 1);
  assert.equal(idx.items[1][3], -157766400);
});

test('fail-closed targetAccount verification and resilient fingerprinted checkpoint recovery', () => {
  // Fail-closed when targetAccount is set but logged-in email is empty!
  assert.equal(verifyTargetAccount('user@example.com', '').ok, false);
  assert.equal(verifyTargetAccount('user@example.com', 'other@example.com').ok, false);
  assert.equal(verifyTargetAccount('User@Example.com', 'user@example.com').ok, true);
  assert.equal(verifyTargetAccount('', '').ok, true);

  const backing = new Map();
  const storage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => backing.set(k, String(v)),
    removeItem: (k) => backing.delete(k),
  };

  const itemsA = [['dk1', 'm1', 'a.jpg', 1700000000, 0], ['dk2', 'm2', 'b.jpg', 1700000100, 0]];
  const itemsB = [['dk9', 'm9', 'z.jpg', 1700000900, 0], ['dk8', 'm8', 'y.jpg', 1700000800, 0]];
  const fpA = computePayloadFingerprint(itemsA, 'user@example.com');
  const fpB = computePayloadFingerprint(itemsB, 'user@example.com');
  assert.notEqual(fpA, fpB);

  assert.equal(saveCheckpoint(storage, { fingerprint: fpA, nextIdx: 1, totalOk: 1, totalFail: 0, failedKeys: [] }), true);
  assert.equal(loadCheckpoint(storage, fpA, itemsA.length).nextIdx, 1);
  // Different payload fingerprint must NOT reuse stale progress!
  assert.equal(loadCheckpoint(storage, fpB, itemsB.length).nextIdx, 0);

  // Corrupt storage JSON & throwing storage recover safely at 0
  backing.set('gptk_date_restorer_v2_state', '{corrupt json');
  assert.equal(loadCheckpoint(storage, fpA, itemsA.length).nextIdx, 0);
  const brokenStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() { throw new Error('SecurityError'); },
  };
  assert.equal(saveCheckpoint(brokenStorage, { fingerprint: fpA, nextIdx: 1, totalOk: 1, totalFail: 0 }), false);
  assert.equal(loadCheckpoint(brokenStorage, fpA, itemsA.length).nextIdx, 0);
  assert.equal(clearCheckpoint(storage), true);
});

test('sendBatchWithBackoff retries HTTP 429/503 with exponential jittered backoff and bisects permanent failures', async () => {
  assert.equal(isTransientError({ status: 429, message: 'Too Many Requests' }), true);
  assert.equal(isTransientError({ status: 503, message: 'Service Unavailable' }), true);
  assert.equal(isTransientError({ status: 400, message: 'Invalid dedupKey' }), false);
  assert.equal(parseRetryAfterMs({ retryAfter: '3' }), 3000);

  const rows = [
    ['dk1', 'm1', 'a.jpg', 1700000001, 0],
    ['dk_bad', 'm2', 'bad.jpg', 1700000002, 0],
    ['dk3', 'm3', 'c.jpg', 1700000003, 0],
    ['dk4', 'm4', 'd.jpg', 1700000004, 0],
  ];

  // 1. Transient HTTP 429 succeeds on retry 2 WITHOUT bisecting the batch!
  let calls429 = 0;
  const delays = [];
  const res429 = await sendBatchWithBackoff(
    {
      async setItemsTimestamp(batch) {
        calls429 += 1;
        if (calls429 <= 2) {
          const err = new Error('HTTP 429 Too Many Requests');
          err.status = 429;
          err.retryAfter = '2';
          throw err;
        }
        return { ok: batch.length };
      },
    },
    rows,
    {
      maxRetries: 3,
      baseDelayMs: 500,
      sleepFn: async (ms) => { delays.push(ms); },
      randomFn: () => 0.5,
    },
  );
  assert.deepEqual(res429, { ok: 4, fail: 0, failedKeys: [], aborted: false });
  assert.equal(calls429, 3);
  assert.deepEqual(delays, [2000, 2000]); // honored Retry-After: 2s

  // 2. Permanent 400 error on one bad item bisects cleanly and isolates ONLY dk_bad
  const resBisect = await sendBatchWithBackoff(
    {
      async setItemsTimestamp(batch) {
        if (batch.some((x) => x.dedupKey === 'dk_bad')) {
          const err = new Error('Invalid dedupKey');
          err.status = 400;
          throw err;
        }
        return { ok: batch.length };
      },
    },
    rows,
    {
      maxRetries: 2,
      baseDelayMs: 10,
      sleepFn: async () => {},
    },
  );
  assert.deepEqual(resBisect, { ok: 3, fail: 1, failedKeys: ['dk_bad'], aborted: false });

  // 3. Respects stopRequested immediately
  const resStop = await sendBatchWithBackoff(
    { async setItemsTimestamp() { throw new Error('should not run'); } },
    rows,
    { shouldStop: () => true },
  );
  assert.equal(resStop.aborted, true);
  assert.equal(resStop.ok, 0);
});
