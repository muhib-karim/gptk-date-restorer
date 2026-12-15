// ES module bridge exposing the production gptk_date_restorer.user.js core
// plus optional Rust/WASM (`rust/date-matcher-wasm`) acceleration.
import '../gptk_date_restorer.user.js';

const core = globalThis.__GPTK_DATE_RESTORER__;

export const {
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
} = core;

export default core;
