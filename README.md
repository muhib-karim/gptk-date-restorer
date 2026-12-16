# gptk-date-restorer

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/muhib-karim/gptk-date-restorer?style=for-the-badge&color=A78BFA&label=License" alt="License"></a>
  <a href="https://github.com/muhib-karim/gptk-date-restorer/stargazers"><img src="https://img.shields.io/github/stars/muhib-karim/gptk-date-restorer?style=for-the-badge&color=FBBF24&label=Stars" alt="GitHub Stars"></a>
  <a href="https://github.com/muhib-karim/gptk-date-restorer/network/members"><img src="https://img.shields.io/github/forks/muhib-karim/gptk-date-restorer?style=for-the-badge&color=38BDF8&label=Forks" alt="GitHub Forks"></a>
  <a href="https://buymeacoffee.com/muhib.karim"><img src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-Support-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=071222&labelColor=0B192E" alt="Buy Me a Coffee"></a>
</p>

Companion userscript and optional Rust/WASM batch date matcher for restoring exact photo and video timestamps in Google Photos via `window.gptkApi.setItemsTimestamp` using a local JSON fix file. Zero external dependencies, zero personal data, and 100% CSP / Trusted-Types compliant.

## Features

- **Standalone Userscript (`gptk_date_restorer.user.js` v2.0.0)**: Runs directly on `https://photos.google.com/*` (`@grant none`, zero `innerHTML`/`outerHTML`/`eval`/`new Function`/`cssText` sinks).
- **O(1) Indexing & Validation**: Deduplicates rows by `dedupKey`, filters invalid timestamps, and builds constant-time `Map` indexes (`byDedupKey`, `byMediaKey`, `byFilename`, `byCanonical`) upon loading the fix JSON.
- **Leap-Year, Pre-1970 UTC, Sub-Hour Timezone & E7 GPS Safety**:
  - Exact proleptic Gregorian calendar validation (`2024-02-29` and `2000-02-29` valid; `2023-02-29` and `1900-02-29` rejected).
  - Accurate negative pre-1970 millisecond/second normalization (`Math.abs(ts) > 1e11`), UTC-12:00..UTC+14:00 offset clamping, and `±HH:MM` formatting for sub-hour offsets (`+05:30`, `+05:45`, `-03:30`).
  - WGS84 E7 GPS coordinate normalization with null-island `(0, 0)` and out-of-range filtering.
- **Fail-Closed Account Verification**: When `targetAccount` is present in the fix JSON, execution is blocked if the active Google Photos email is missing/unhydrated or does not match case-insensitively.
- **Fingerprinted Checkpoint Recovery**: Stores `{ fingerprint, nextIdx, totalOk, totalFail, failedKeys }` in `localStorage` with `try/catch` guards; automatically resets if a different fix JSON payload is loaded or storage is corrupted.
- **HTTP 429 / 5xx Exponential Jittered Backoff**: Retries transient rate-limit and server errors (honoring `Retry-After`) before bisecting a batch to isolate single permanently failing items, and respects `Stop` immediately.
- **Optional Rust/WASM Acceleration (`rust/date-matcher-wasm`)**: Fat-LTO `wasm-pack` crate (`57.6 KB` stripped `.wasm`, `0` clippy warnings) with 100%-parity pure-JS fallback (`src/date-matcher.mjs`).

## Quick Start

### Browser Userscript

1. Install [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/) along with Google Photos Toolkit (`window.gptkApi`).
2. Install [`gptk_date_restorer.user.js`](gptk_date_restorer.user.js).
3. Open `https://photos.google.com/`, wait for `gptkApi: READY`, click **Load JSON**, verify with **Test 1 Item**, then click **Run All** → **CONFIRM RUN**.

Expected local JSON payload format:

```json
{
  "targetAccount": "user@example.com",
  "items": [
    ["dedupKey", "mediaKey", "IMG_20240229_143022.jpg", 1709217022, 19800, null, "2024-02-29 20:00:22 +05:30"]
  ]
}
```

### Node.js Verification & Benchmarks

```bash
npm run check                                       # syntax-check all JS/MJS files
GPTK_DISABLE_WASM=1 npm test                        # pure-JS fallback mode
npm run build:wasm                                  # optional: compile rust/date-matcher-wasm via wasm-pack
GPTK_REQUIRE_WASM=1 npm test                        # Rust/WASM + 100% parity mode
npm run bench:rust                                  # run 100k filename & 50k×50k matching benchmark
```

## Performance & Rust/WASM Acceleration

Verified benchmarks on Node `v22.23.5` (`linux-x64`, reproducible via `npm run bench:rust` -> [`benchmarks/results-rust-accel.json`](benchmarks/results-rust-accel.json), 100% result parity verified between Pure-JS and Rust/WASM):

| Workload | Before (Legacy Regex / Linear) | After (Pure-JS Core) | After (Rust/WASM) | Speedup |
|---|---:|---:|---:|---:|
| Batch filename date parsing (100,000 filenames) | `102.16 ms` | `52.98 ms` (`1.93×`) | **`41.53 ms`** | **`2.46×`** vs before / **`1.28×`** vs JS |
| Library-to-fix matching (50,000 × 50,000 w/ `-edited`, `(1)`, collisions) | `11,165.48 ms` (est. from 250-row sample `55.83 ms`) | `108.50 ms` (`102.9×`) | **`72.09 ms`** | **`154.9×`** vs before / **`1.51×`** vs JS |
| Timestamp/TZ + E7 GPS normalization (100,000 rows) | `18.55 ms` | `4.98 ms` (`3.72×`) | **`3.99 ms`** | **`4.65×`** vs before / **`1.25×`** vs JS |

## Security & Reliability Audit Summary (v1.2 → v2.0.0)

- **Fail-closed account check**: Fixed bypass where an empty/unhydrated `WIZ_global_data.oPEP7c` skipped `targetAccount` verification.
- **Pre-1970 & timezone bugs**: Replaced `ts > 1e11` (which multiplied negative pre-1970 ms timestamps by 1000 into `RangeError`) with `Math.abs(ts) > 1e11` + finite/range guards, and replaced inaccurate `.toFixed(1)` hour formatting with exact `±HH:MM` offsets.
- **Checkpoint corruption & cross-file collision**: Replaced bare `localStorage` integer index with fingerprinted JSON checkpoints guarded against `NaN`, negative values, corrupt JSON, and `QuotaExceededError`.
- **Rate-limit backoff**: Replaced immediate recursive bisection on every error with exponential jittered backoff on HTTP 429/5xx (honoring `Retry-After`) before bisecting permanent per-item failures, plus immediate `stopRequested` checks and `pagehide` interval cleanup.
- **Strict CSP / Trusted Types**: Removed `style.cssText` and `.onclick` assignments in favor of `Object.assign(node.style, ...)` and `addEventListener`, with zero HTML string sinks verified by automated tests.

## Project Structure

```
gptk_date_restorer.user.js     Standalone v2.0.0 userscript (zero deps, Trusted-Types safe)
src/date-matcher.mjs           ES module bridge over the userscript core + optional WASM hook
rust/date-matcher-wasm/        Optional Rust/WASM batch date parser, O(1) matcher & E7 normalizer
tests/date-restorer.test.mjs   Dual-mode unit, parity, CSP, checkpoint & 429 backoff tests
benchmarks/bench_rust_accel.mjs Reproducible 100k-item benchmark
.github/workflows/release.yml  Tag-triggered release workflow (.user.js + WASM bundle + SHA256SUMS.txt)
```


## Support

<p align="center">
  If <strong>gptk-date-restorer</strong> saves you time, consider supporting ongoing development:
</p>
<p align="center">
  <a href="https://buymeacoffee.com/muhib.karim" target="_blank" rel="noopener noreferrer">
    <img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" height="48">
  </a>
</p>
## License

MIT
