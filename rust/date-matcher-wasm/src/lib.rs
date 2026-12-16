use std::collections::HashMap;
use std::hash::{BuildHasher, Hasher};
use wasm_bindgen::prelude::*;

// ---------------------------------------------------------------------------
// Avalanched 64-bit FxHash (collision-resistant on shared filename prefixes)
// ---------------------------------------------------------------------------

#[derive(Default)]
struct FxHasher {
    hash: u64,
}

impl FxHasher {
    const K: u64 = 0x517c_c1b7_2722_0a95;

    #[inline]
    fn add_word(&mut self, word: u64) {
        self.hash = (self.hash.rotate_left(5) ^ word).wrapping_mul(Self::K);
    }
}

impl Hasher for FxHasher {
    #[inline]
    fn finish(&self) -> u64 {
        let mut h = self.hash;
        h ^= h >> 33;
        h = h.wrapping_mul(0xff51_afd7_ed55_8ccd);
        h ^= h >> 33;
        h
    }

    #[inline]
    fn write(&mut self, mut bytes: &[u8]) {
        while bytes.len() >= 8 {
            let chunk = u64::from_le_bytes([
                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            ]);
            self.add_word(chunk);
            bytes = &bytes[8..];
        }
        if bytes.len() >= 4 {
            let chunk = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64;
            self.add_word(chunk);
            bytes = &bytes[4..];
        }
        for &b in bytes {
            self.add_word(b as u64);
        }
    }
}

#[derive(Default, Clone, Copy)]
struct FxBuildHasher;

impl BuildHasher for FxBuildHasher {
    type Hasher = FxHasher;

    #[inline]
    fn build_hasher(&self) -> Self::Hasher {
        FxHasher::default()
    }
}

type FastMap<K, V> = HashMap<K, V, FxBuildHasher>;

// ---------------------------------------------------------------------------
// Gregorian Calendar & UTC Epoch Math (Zero-Alloc, Leap-Year Exact, Pre-1970 Safe)
// ---------------------------------------------------------------------------

#[inline]
pub fn is_leap_year(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

#[inline]
pub fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

#[wasm_bindgen]
pub fn validate_gregorian_date(
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
) -> bool {
    if !(1900..=2100).contains(&year) || !(1..=12).contains(&month) {
        return false;
    }
    let dim = days_in_month(year, month);
    day >= 1 && day <= dim && hour <= 23 && minute <= 59 && second <= 59
}

/// Howard Hinnant's proleptic Gregorian days-from-civil algorithm (exact for pre-1970 & post-1970).
#[inline]
pub fn civil_to_unix_sec(
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
) -> i64 {
    let y = year as i64 - if month <= 2 { 1 } else { 0 };
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64; // [0, 399]
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1; // [0, 365]
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy; // [0, 146096]
    let days = era * 146_097 + doe as i64 - 719_468;
    days * 86_400 + (hour as i64) * 3_600 + (minute as i64) * 60 + (second as i64)
}

// ---------------------------------------------------------------------------
// Timestamp, Timezone, and E7 GPS Normalization
// ---------------------------------------------------------------------------

// Valid photo/media epoch bounds: 1900-01-01T00:00:00Z .. 2100-12-31T23:59:59Z
const MIN_EPOCH_SEC: f64 = -2_208_988_800.0;
const MAX_EPOCH_SEC: f64 = 4_133_980_799.0;
// Valid IANA UTC offsets: UTC-12:00 (-43200s) .. UTC+14:00 (+50400s)
const MIN_TZ_SEC: f64 = -43_200.0;
const MAX_TZ_SEC: f64 = 50_400.0;

/// Normalizes a single timestamp (seconds or milliseconds, including negative pre-1970)
/// to integer UTC seconds, returning `f64::NAN` if invalid or out of range.
#[inline]
pub fn normalize_timestamp_sec_one(ts: f64) -> f64 {
    if !ts.is_finite() {
        return f64::NAN;
    }
    let sec = if ts.abs() > 1e11 {
        (ts / 1000.0).trunc()
    } else {
        ts.trunc()
    };
    if !(MIN_EPOCH_SEC..=MAX_EPOCH_SEC).contains(&sec) {
        return f64::NAN;
    }
    sec
}

/// Normalizes a timezone offset (seconds or milliseconds) to clamped UTC seconds,
/// optionally flipping the sign (GPTK API quirk toggle).
#[inline]
pub fn normalize_timezone_sec_one(tz: f64, flip_sign: bool) -> f64 {
    if !tz.is_finite() {
        return 0.0;
    }
    let mut sec = if tz.abs() > 100_000.0 {
        (tz / 1000.0).round()
    } else {
        tz.round()
    };
    if flip_sign {
        sec = -sec;
    }
    if !(MIN_TZ_SEC..=MAX_TZ_SEC).contains(&sec) {
        return 0.0;
    }
    if sec == 0.0 {
        0.0
    } else {
        sec
    }
}

/// Batch normalizes `(ts_in[i], tz_in[i])` into interleaved `[ts_sec0, tz_sec0, ...]`.
#[wasm_bindgen]
pub fn normalize_timestamps_and_tz(ts_in: &[f64], tz_in: &[f64], flip_sign: bool) -> Vec<f64> {
    let n = ts_in.len().min(tz_in.len());
    let mut out = Vec::with_capacity(n * 2);
    for i in 0..n {
        out.push(normalize_timestamp_sec_one(ts_in[i]));
        out.push(normalize_timezone_sec_one(tz_in[i], flip_sign));
    }
    out
}

/// Normalizes Google Takeout / Photos E7 integer GPS coordinates (`lat * 1e7`, `lon * 1e7`)
/// to validated WGS84 degrees `[lat0, lon0, ...]`, returning `NaN, NaN` for null-island (0,0)
/// or out-of-range coordinates.
#[wasm_bindgen]
pub fn normalize_e7_coords(lat_e7: &[i32], lon_e7: &[i32]) -> Vec<f64> {
    let n = lat_e7.len().min(lon_e7.len());
    let mut out = Vec::with_capacity(n * 2);
    for i in 0..n {
        let la = lat_e7[i];
        let lo = lon_e7[i];
        if (la == 0 && lo == 0)
            || !(-900_000_000..=900_000_000).contains(&la)
            || !(-1_800_000_000..=1_800_000_000).contains(&lo)
        {
            out.push(f64::NAN);
            out.push(f64::NAN);
        } else {
            out.push(la as f64 / 1e7);
            out.push(lo as f64 / 1e7);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Fast Filename Date Parser & Canonicalizer (100% parity with JS)
// ---------------------------------------------------------------------------

#[inline]
fn parse_digits(b: &[u8]) -> Option<u32> {
    let mut val = 0u32;
    for &c in b {
        if !c.is_ascii_digit() {
            return None;
        }
        val = val * 10 + (c - b'0') as u32;
    }
    Some(val)
}

#[inline]
fn is_sep(b: u8) -> bool {
    matches!(b, b'-' | b'_' | b'.' | b' ' | b'T' | b't')
}

#[inline]
fn is_date_sep(b: u8) -> bool {
    matches!(b, b'-' | b'_' | b'.')
}

#[inline]
fn is_time_sep(b: u8) -> bool {
    matches!(b, b'-' | b'_' | b'.' | b':')
}

/// Parses common camera / messaging / screenshot / Takeout filename date patterns.
/// Returns `(epoch_sec, confidence)`:
/// - `2`: full date + time (YYYYMMDD_HHMMSS, YYYY-MM-DD HH.MM.SS, etc.)
/// - `1`: date-only (e.g. `IMG-20230812-WA0004.jpg`, `2021-07-04.jpg`, defaults to 12:00:00Z)
/// - `0`: no valid date found (`epoch_sec = f64::NAN`)
pub fn parse_filename_date_one(filename: &str) -> (f64, u8) {
    // Strip directory path if present
    let base = filename.rsplit(['/', '\\']).next().unwrap_or(filename);
    let b = base.as_bytes();
    let n = b.len();

    // Pattern 1: Separated YYYY[-_.]MM[-_.]DD (with optional HH[-_.:]MM[-_.:]SS)
    let mut i = 0usize;
    while i + 10 <= n {
        if (i == 0 || !b[i - 1].is_ascii_digit())
            && b[i..i + 4].iter().all(u8::is_ascii_digit)
            && is_date_sep(b[i + 4])
            && b[i + 5].is_ascii_digit()
            && b[i + 6].is_ascii_digit()
            && b[i + 7] == b[i + 4]
            && b[i + 8].is_ascii_digit()
            && b[i + 9].is_ascii_digit()
            && (i + 10 == n || !b[i + 10].is_ascii_digit())
        {
            let year = parse_digits(&b[i..i + 4]).unwrap() as i32;
            let month = parse_digits(&b[i + 5..i + 7]).unwrap();
            let day = parse_digits(&b[i + 8..i + 10]).unwrap();
            if (1970..=2100).contains(&year) && validate_gregorian_date(year, month, day, 0, 0, 0) {
                // Check for time part after 1 separator
                if i + 19 <= n
                    && is_sep(b[i + 10])
                    && b[i + 11].is_ascii_digit()
                    && b[i + 12].is_ascii_digit()
                    && is_time_sep(b[i + 13])
                    && b[i + 14].is_ascii_digit()
                    && b[i + 15].is_ascii_digit()
                    && is_time_sep(b[i + 16])
                    && b[i + 17].is_ascii_digit()
                    && b[i + 18].is_ascii_digit()
                    && (i + 19 == n || !b[i + 19].is_ascii_digit())
                {
                    let hh = parse_digits(&b[i + 11..i + 13]).unwrap();
                    let mm = parse_digits(&b[i + 14..i + 16]).unwrap();
                    let ss = parse_digits(&b[i + 17..i + 19]).unwrap();
                    if validate_gregorian_date(year, month, day, hh, mm, ss) {
                        return (civil_to_unix_sec(year, month, day, hh, mm, ss) as f64, 2);
                    }
                }
                return (civil_to_unix_sec(year, month, day, 12, 0, 0) as f64, 1);
            }
        }
        i += 1;
    }

    // Pattern 2: Compact YYYYMMDD (with optional sep + HHMMSS[mmm], e.g. IMG_20240229_143022.jpg, PXL_20240615_183045123.jpg, VID-20230812-WA0004.mp4)
    let mut j = 0usize;
    while j + 8 <= n {
        if (j == 0 || !b[j - 1].is_ascii_digit())
            && b[j..j + 8].iter().all(u8::is_ascii_digit)
            && (j + 8 == n || !b[j + 8].is_ascii_digit())
        {
            let year = parse_digits(&b[j..j + 4]).unwrap() as i32;
            let month = parse_digits(&b[j + 4..j + 6]).unwrap();
            let day = parse_digits(&b[j + 6..j + 8]).unwrap();
            if (1970..=2100).contains(&year) && validate_gregorian_date(year, month, day, 0, 0, 0) {
                if j + 15 <= n
                    && is_sep(b[j + 8])
                    && b[j + 9..j + 15].iter().all(u8::is_ascii_digit)
                {
                    // Allow optional 3-digit milliseconds (PXL_..._HHMMSSmmm)
                    let digits_after = b[j + 9..].iter().take_while(|c| c.is_ascii_digit()).count();
                    if digits_after == 6 || digits_after == 9 {
                        let hh = parse_digits(&b[j + 9..j + 11]).unwrap();
                        let mm = parse_digits(&b[j + 11..j + 13]).unwrap();
                        let ss = parse_digits(&b[j + 13..j + 15]).unwrap();
                        if validate_gregorian_date(year, month, day, hh, mm, ss) {
                            return (civil_to_unix_sec(year, month, day, hh, mm, ss) as f64, 2);
                        }
                    }
                }
                return (civil_to_unix_sec(year, month, day, 12, 0, 0) as f64, 1);
            }
        }
        j += 1;
    }

    // Pattern 3: Compact 14-digit YYYYMMDDHHMMSS
    let mut k = 0usize;
    while k + 14 <= n {
        if (k == 0 || !b[k - 1].is_ascii_digit())
            && b[k..k + 14].iter().all(u8::is_ascii_digit)
            && (k + 14 == n || !b[k + 14].is_ascii_digit())
        {
            let year = parse_digits(&b[k..k + 4]).unwrap() as i32;
            let month = parse_digits(&b[k + 4..k + 6]).unwrap();
            let day = parse_digits(&b[k + 6..k + 8]).unwrap();
            let hh = parse_digits(&b[k + 8..k + 10]).unwrap();
            let mm = parse_digits(&b[k + 10..k + 12]).unwrap();
            let ss = parse_digits(&b[k + 12..k + 14]).unwrap();
            if (1970..=2100).contains(&year)
                && validate_gregorian_date(year, month, day, hh, mm, ss)
            {
                return (civil_to_unix_sec(year, month, day, hh, mm, ss) as f64, 2);
            }
        }
        k += 1;
    }

    (f64::NAN, 0)
}

#[wasm_bindgen]
pub fn parse_filename_date_packed(name_bytes: &[u8], name_offs: &[u32]) -> Vec<f64> {
    if name_offs.len() < 2 {
        return Vec::new();
    }
    let count = name_offs.len() - 1;
    let mut out = Vec::with_capacity(count * 2);
    for i in 0..count {
        let s = name_offs[i] as usize;
        let e = name_offs[i + 1] as usize;
        if s <= e && e <= name_bytes.len() {
            if let Ok(name) = std::str::from_utf8(&name_bytes[s..e]) {
                let (ts, conf) = parse_filename_date_one(name);
                out.push(ts);
                out.push(conf as f64);
                continue;
            }
        }
        out.push(f64::NAN);
        out.push(0.0);
    }
    out
}

const EDITED_SUFFIXES: &[&str] = &[
    "-edited",
    "_edited",
    "-bearbeitet",
    "-modifié",
    "-modifie",
    "-modificato",
    "-editado",
    "-bewerkt",
    "-edytowane",
];

/// Canonicalizes a media filename for O(1) Takeout/library reconciliation:
/// strips path, lowercases, strips media extension(s) (`.json`, `.jpg`, `.heic`, etc.),
/// strips localized `-edited` suffixes and duplicate counters like ` (1)` or `(2)`.
pub fn canonicalize_filename_into(raw: &str, out: &mut String) {
    out.clear();
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    for ch in base.chars() {
        if ch.is_ascii() {
            out.push((ch as u8).to_ascii_lowercase() as char);
        } else {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
        }
    }

    // Strip `.supplemental-metadata.json` or `.json` sidecar suffix
    if let Some(stripped) = out.strip_suffix(".supplemental-metadata.json") {
        let len = stripped.len();
        out.truncate(len);
    } else if let Some(stripped) = out.strip_suffix(".json") {
        let len = stripped.len();
        out.truncate(len);
    }

    // Strip final media extension if 2..=5 ascii alnum chars (e.g. .jpg, .jpeg, .heic, .mp4)
    if let Some(dot) = out.rfind('.') {
        let ext = &out[dot + 1..];
        if (2..=5).contains(&ext.len()) && ext.bytes().all(|b| b.is_ascii_alphanumeric()) && dot > 0
        {
            out.truncate(dot);
        }
    }

    // Strip trailing duplicate counter like `(1)` or ` (12)`
    loop {
        let trimmed = out.trim_end();
        let bytes = trimmed.as_bytes();
        if bytes.ends_with(b")") {
            if let Some(open) = trimmed.rfind('(') {
                let inside = &trimmed[open + 1..trimmed.len() - 1];
                if !inside.is_empty()
                    && inside.len() <= 4
                    && inside.bytes().all(|b| b.is_ascii_digit())
                {
                    let new_len = trimmed[..open].trim_end().len();
                    if new_len > 0 {
                        out.truncate(new_len);
                        continue;
                    }
                }
            }
        }
        let tlen = trimmed.len();
        out.truncate(tlen);
        break;
    }

    // Strip localized `-edited` suffix
    for &suf in EDITED_SUFFIXES {
        if out.ends_with(suf) && out.len() > suf.len() {
            let new_len = out.len() - suf.len();
            out.truncate(new_len);
            break;
        }
    }
}

#[wasm_bindgen]
pub fn canonicalize_filename(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    canonicalize_filename_into(raw, &mut out);
    out
}

// ---------------------------------------------------------------------------
// O(1) Batch Library-to-Fix Matcher (100% parity with JS DateMatcherIndex)
// ---------------------------------------------------------------------------

/// Matches `N` library items against `M` fix records (EXIF / Takeout JSON) in O(N + M) time.
///
/// Resolution order per library item `i`:
/// 1. Exact case-insensitive filename match (`kind = 1`) — if multiple fixes collide on the exact
///    filename with conflicting timestamps (`> tolerance_sec`), returns `(-2, 3)` (collision).
/// 2. Canonical filename stem match (`kind = 2`) — stripping `-edited`, `(1)`, `.json`/media ext.
///    If multiple fixes share the canonical stem with timestamps differing by `> tolerance_sec`,
///    returns `(-2, 3)` (collision).
/// 3. Fallback filename-parsed timestamp match (`kind = 4`, index `-3` signaling parsed-from-name)
///    when `allow_filename_fallback` is true and filename contains a valid date!
/// 4. Unmatched -> `(-1, 0)`.
///
/// Returns interleaved `[match_fix_idx0, match_kind0, match_fix_idx1, match_kind1, ...]`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn match_date_batch_packed(
    lib_bytes: &[u8],
    lib_offs: &[u32],
    fix_bytes: &[u8],
    fix_offs: &[u32],
    fix_ts_sec: &[f64],
    tolerance_sec: f64,
    allow_filename_fallback: bool,
) -> Vec<i32> {
    if lib_offs.len() < 2 {
        return Vec::new();
    }
    let lib_n = lib_offs.len() - 1;
    let fix_n = if fix_offs.len() >= 2 {
        (fix_offs.len() - 1).min(fix_ts_sec.len())
    } else {
        0
    };

    // Index state: >= 0 = unique fix index; -2 = ambiguous timestamp collision
    let mut exact_map: FastMap<String, i32> =
        FastMap::with_capacity_and_hasher(fix_n, FxBuildHasher);
    let mut canon_map: FastMap<String, i32> =
        FastMap::with_capacity_and_hasher(fix_n, FxBuildHasher);

    let mut exact_buf = String::with_capacity(64);
    let mut canon_buf = String::with_capacity(64);

    for f in 0..fix_n {
        let s = fix_offs[f] as usize;
        let e = fix_offs[f + 1] as usize;
        if s >= e || e > fix_bytes.len() {
            continue;
        }
        let Ok(raw) = std::str::from_utf8(&fix_bytes[s..e]) else {
            continue;
        };
        let ts = normalize_timestamp_sec_one(fix_ts_sec[f]);
        if !ts.is_finite() {
            continue;
        }

        // Exact lowercased basename
        let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
        exact_buf.clear();
        for ch in base.chars() {
            if ch.is_ascii() {
                exact_buf.push((ch as u8).to_ascii_lowercase() as char);
            } else {
                for lc in ch.to_lowercase() {
                    exact_buf.push(lc);
                }
            }
        }
        let fi = f as i32;
        match exact_map.get_mut(&exact_buf) {
            Some(slot) => {
                if *slot >= 0 {
                    let prev_ts = normalize_timestamp_sec_one(fix_ts_sec[*slot as usize]);
                    if (prev_ts - ts).abs() > tolerance_sec {
                        *slot = -2;
                    }
                }
            }
            None => {
                exact_map.insert(exact_buf.clone(), fi);
            }
        }

        // Canonical stem
        canonicalize_filename_into(raw, &mut canon_buf);
        if !canon_buf.is_empty() {
            match canon_map.get_mut(&canon_buf) {
                Some(slot) => {
                    if *slot >= 0 {
                        let prev_ts = normalize_timestamp_sec_one(fix_ts_sec[*slot as usize]);
                        if (prev_ts - ts).abs() > tolerance_sec {
                            *slot = -2;
                        }
                    }
                }
                None => {
                    canon_map.insert(canon_buf.clone(), fi);
                }
            }
        }
    }

    let mut out = Vec::with_capacity(lib_n * 2);
    for i in 0..lib_n {
        let s = lib_offs[i] as usize;
        let e = lib_offs[i + 1] as usize;
        if s >= e || e > lib_bytes.len() {
            out.push(-1);
            out.push(0);
            continue;
        }
        let Ok(raw) = std::str::from_utf8(&lib_bytes[s..e]) else {
            out.push(-1);
            out.push(0);
            continue;
        };

        let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
        exact_buf.clear();
        for ch in base.chars() {
            if ch.is_ascii() {
                exact_buf.push((ch as u8).to_ascii_lowercase() as char);
            } else {
                for lc in ch.to_lowercase() {
                    exact_buf.push(lc);
                }
            }
        }

        if let Some(&hit) = exact_map.get(&exact_buf) {
            if hit == -2 {
                out.push(-2);
                out.push(3);
            } else {
                out.push(hit);
                out.push(1);
            }
            continue;
        }

        canonicalize_filename_into(raw, &mut canon_buf);
        if let Some(&hit) = canon_map.get(&canon_buf) {
            if hit == -2 {
                out.push(-2);
                out.push(3);
            } else {
                out.push(hit);
                out.push(2);
            }
            continue;
        }

        if allow_filename_fallback {
            let (_ts, conf) = parse_filename_date_one(raw);
            if conf > 0 {
                out.push(-3);
                out.push(4);
                continue;
            }
        }

        out.push(-1);
        out.push(0);
    }

    out
}

/// Zero-copy NUL-delimited batch filename date parser (single JS->WASM string transfer).
#[wasm_bindgen]
pub fn parse_filename_date_delimited(joined_nul: &str) -> Vec<f64> {
    if joined_nul.is_empty() {
        return Vec::new();
    }
    let est = joined_nul.bytes().filter(|&b| b == 0).count() + 1;
    let mut out = Vec::with_capacity(est * 2);
    for name in joined_nul.split('\0') {
        let (ts, conf) = parse_filename_date_one(name);
        out.push(ts);
        out.push(conf as f64);
    }
    out
}

/// Zero-copy NUL-delimited O(1) batch matcher using contiguous arena slicing
/// (eliminating 100k per-string heap allocations in both JS and Rust).
#[wasm_bindgen]
pub fn match_date_batch_delimited(
    lib_nul: &str,
    fix_nul: &str,
    fix_ts_sec: &[f64],
    tolerance_sec: f64,
    allow_filename_fallback: bool,
) -> Vec<i32> {
    if lib_nul.is_empty() {
        return Vec::new();
    }
    let fix_n = fix_ts_sec.len();

    // Build contiguous lowercase exact & canonical arenas so HashMap stores (&str) slices
    // with ZERO per-item String allocations!
    let mut exact_arena = String::with_capacity(fix_nul.len());
    let mut exact_ranges: Vec<(usize, usize, u32)> = Vec::with_capacity(fix_n);
    let mut canon_arena = String::with_capacity(fix_nul.len());
    let mut canon_ranges: Vec<(usize, usize, u32)> = Vec::with_capacity(fix_n);
    let mut tmp_canon = String::with_capacity(64);

    if !fix_nul.is_empty() {
        for (f, raw) in fix_nul.split('\0').enumerate() {
            if f >= fix_n {
                break;
            }
            if raw.is_empty() {
                continue;
            }
            let ts = normalize_timestamp_sec_one(fix_ts_sec[f]);
            if !ts.is_finite() {
                continue;
            }

            let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
            if !base.is_empty() {
                let s0 = exact_arena.len();
                for ch in base.chars() {
                    if ch.is_ascii() {
                        exact_arena.push((ch as u8).to_ascii_lowercase() as char);
                    } else {
                        for lc in ch.to_lowercase() {
                            exact_arena.push(lc);
                        }
                    }
                }
                exact_ranges.push((s0, exact_arena.len(), f as u32));
            }

            canonicalize_filename_into(raw, &mut tmp_canon);
            if !tmp_canon.is_empty() {
                let c0 = canon_arena.len();
                canon_arena.push_str(&tmp_canon);
                canon_ranges.push((c0, canon_arena.len(), f as u32));
            }
        }
    }

    let mut exact_map: FastMap<&str, i32> =
        FastMap::with_capacity_and_hasher(exact_ranges.len(), FxBuildHasher);
    for &(s, e, fu) in &exact_ranges {
        let key = &exact_arena[s..e];
        let fi = fu as i32;
        let ts = normalize_timestamp_sec_one(fix_ts_sec[fu as usize]);
        match exact_map.get_mut(key) {
            Some(slot) => {
                if *slot >= 0 {
                    let prev_ts = normalize_timestamp_sec_one(fix_ts_sec[*slot as usize]);
                    if (prev_ts - ts).abs() > tolerance_sec {
                        *slot = -2;
                    }
                }
            }
            None => {
                exact_map.insert(key, fi);
            }
        }
    }

    let mut canon_map: FastMap<&str, i32> =
        FastMap::with_capacity_and_hasher(canon_ranges.len(), FxBuildHasher);
    for &(s, e, fu) in &canon_ranges {
        let key = &canon_arena[s..e];
        let fi = fu as i32;
        let ts = normalize_timestamp_sec_one(fix_ts_sec[fu as usize]);
        match canon_map.get_mut(key) {
            Some(slot) => {
                if *slot >= 0 {
                    let prev_ts = normalize_timestamp_sec_one(fix_ts_sec[*slot as usize]);
                    if (prev_ts - ts).abs() > tolerance_sec {
                        *slot = -2;
                    }
                }
            }
            None => {
                canon_map.insert(key, fi);
            }
        }
    }

    let lib_est = lib_nul.bytes().filter(|&b| b == 0).count() + 1;
    let mut out = Vec::with_capacity(lib_est * 2);
    let mut exact_buf = String::with_capacity(64);
    let mut canon_buf = String::with_capacity(64);

    for raw in lib_nul.split('\0') {
        if raw.is_empty() {
            out.push(-1);
            out.push(0);
            continue;
        }
        let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
        exact_buf.clear();
        for ch in base.chars() {
            if ch.is_ascii() {
                exact_buf.push((ch as u8).to_ascii_lowercase() as char);
            } else {
                for lc in ch.to_lowercase() {
                    exact_buf.push(lc);
                }
            }
        }

        if let Some(&hit) = exact_map.get(exact_buf.as_str()) {
            if hit == -2 {
                out.push(-2);
                out.push(3);
            } else {
                out.push(hit);
                out.push(1);
            }
            continue;
        }

        canonicalize_filename_into(raw, &mut canon_buf);
        if let Some(&hit) = canon_map.get(canon_buf.as_str()) {
            if hit == -2 {
                out.push(-2);
                out.push(3);
            } else {
                out.push(hit);
                out.push(2);
            }
            continue;
        }

        if allow_filename_fallback {
            let (_ts, conf) = parse_filename_date_one(raw);
            if conf > 0 {
                out.push(-3);
                out.push(4);
                continue;
            }
        }

        out.push(-1);
        out.push(0);
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pack(items: &[&str]) -> (Vec<u8>, Vec<u32>) {
        let mut bytes = Vec::new();
        let mut offs = Vec::with_capacity(items.len() + 1);
        offs.push(0);
        for s in items {
            bytes.extend_from_slice(s.as_bytes());
            offs.push(bytes.len() as u32);
        }
        (bytes, offs)
    }

    #[test]
    fn test_leap_year_and_pre_1970_timestamps() {
        assert!(validate_gregorian_date(2024, 2, 29, 14, 30, 0));
        assert!(validate_gregorian_date(2000, 2, 29, 0, 0, 0));
        assert!(!validate_gregorian_date(2023, 2, 29, 12, 0, 0));
        assert!(!validate_gregorian_date(1900, 2, 29, 12, 0, 0));

        // Pre-1970 negative timestamp in ms vs sec must both normalize cleanly
        assert_eq!(
            normalize_timestamp_sec_one(-157_766_400_000.0),
            -157_766_400.0
        );
        assert_eq!(normalize_timestamp_sec_one(-157_766_400.0), -157_766_400.0);
        assert!(normalize_timestamp_sec_one(f64::NAN).is_nan());

        // Timezone sign flip and out-of-range clamp
        assert_eq!(normalize_timezone_sec_one(19_800.0, false), 19_800.0); // +05:30
        assert_eq!(normalize_timezone_sec_one(19_800_000.0, true), -19_800.0);
        assert_eq!(normalize_timezone_sec_one(99_999.0, false), 0.0);
    }

    #[test]
    fn test_filename_parsing_and_canonicalization() {
        let (ts1, c1) = parse_filename_date_one("IMG_20240229_143022.jpg");
        assert_eq!(c1, 2);
        assert_eq!(ts1, civil_to_unix_sec(2024, 2, 29, 14, 30, 22) as f64);

        // Invalid leap day 2023-02-29 must be rejected!
        let (ts_bad, c_bad) = parse_filename_date_one("IMG_20230229_143022.jpg");
        assert_eq!(c_bad, 0);
        assert!(ts_bad.is_nan());

        let (ts2, c2) = parse_filename_date_one("PXL_20240615_183045123.MP.jpg");
        assert_eq!(c2, 2);
        assert_eq!(ts2, civil_to_unix_sec(2024, 6, 15, 18, 30, 45) as f64);

        let (ts3, c3) = parse_filename_date_one("VID-20230812-WA0004.mp4");
        assert_eq!(c3, 1);
        assert_eq!(ts3, civil_to_unix_sec(2023, 8, 12, 12, 0, 0) as f64);

        assert_eq!(
            canonicalize_filename("IMG_20240229_143022-edited (1).jpg"),
            "img_20240229_143022"
        );
        assert_eq!(
            canonicalize_filename("Photo-bearbeitet.jpg.supplemental-metadata.json"),
            "photo"
        );
    }

    #[test]
    fn test_batch_matching_and_collision_detection() {
        let lib = [
            "IMG_20240229_143022.jpg",
            "IMG_20240229_143022-edited (1).jpg",
            "DUP_PHOTO.jpg",
            "Screenshot_2022-11-03-09-15-42.png",
            "unknown_scan.jpg",
        ];
        let fixes = ["IMG_20240229_143022.jpg", "DUP_PHOTO.jpg", "DUP_PHOTO.jpg"];
        let fix_ts = [1_709_217_022.0, 1_600_000_000.0, 1_700_000_000.0];
        let (lb, lo) = pack(&lib);
        let (fb, fo) = pack(&fixes);

        let res = match_date_batch_packed(&lb, &lo, &fb, &fo, &fix_ts, 2.0, true);
        assert_eq!(res, vec![0, 1, 0, 2, -2, 3, -3, 4, -1, 0]);
    }

    #[test]
    fn test_e7_coords() {
        let out = normalize_e7_coords(&[377_749_295, 0, 950_000_000], &[-1_224_194_155, 0, 0]);
        assert!((out[0] - 37.7749295).abs() < 1e-7);
        assert!((out[1] - (-122.4194155)).abs() < 1e-7);
        assert!(out[2].is_nan() && out[3].is_nan());
        assert!(out[4].is_nan() && out[5].is_nan());
    }
}
