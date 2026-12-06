// ==UserScript==
// @name         GPTK Date Restorer
// @namespace    local.photos.audit
// @version      1.2
// @description  Restore exact photo/video dates via window.gptkApi.setItemsTimestamp using a local JSON fix file
// @match        https://photos.google.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  const STORAGE_KEY = 'gptk_date_restorer_v1_idx';
  const BATCH_SIZE = 50;
  const DELAY_MS = 1500;

  let payload = null;
  let running = false;
  let stopRequested = false;
  let armed = false;
  let wakeLock = null;
  const logLines = [];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const getApi = () => window.gptkApi;
  const getEmail = () => window.WIZ_global_data?.oPEP7c || '';

  function el(tag, css, text) {
    const node = document.createElement(tag);
    if (css) node.style.cssText = css;
    if (text != null) node.textContent = text;
    return node;
  }

  function fmtTs(ts, tz) {
    if (ts == null) return 'null';
    const ms = ts > 1e11 ? ts : ts * 1000;
    const tzMs = tz == null ? 0 : (Math.abs(tz) > 100000 ? tz : tz * 1000);
    const utc = new Date(ms).toISOString().slice(0, 19) + 'Z';
    const loc = new Date(ms + tzMs).toISOString().slice(0, 19);
    const hrs = (tzMs / 3600000).toFixed(1);
    return `${loc} (UTC ${utc}, tz ${Number(hrs) >= 0 ? '+' : ''}${hrs}h)`;
  }

  function buildUI() {
    if (document.getElementById('gptk-restorer-box')) return;

    const box = el('div', 'position:fixed;top:64px;left:12px;right:12px;max-width:480px;z-index:2147483647;background:#111827;color:#f9fafb;border:2px solid #3b82f6;border-radius:12px;padding:12px;font:13px/1.4 system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.65);');
    box.id = 'gptk-restorer-box';

    const hdr = el('div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;');
    hdr.appendChild(el('strong', '', 'Date Restorer (GPTK)'));
    const btnMin = el('button', 'background:#374151;color:#fff;border:0;border-radius:6px;padding:6px 10px;cursor:pointer;', 'Hide Restorer');
    hdr.appendChild(btnMin);
    box.appendChild(hdr);

    const body = el('div', '');
    box.appendChild(body);

    const acctEl = el('div', 'color:#9ca3af;margin-bottom:8px;', 'Checking account & gptkApi...');
    body.appendChild(acctEl);

    const row = el('div', 'display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px;');
    const btnLoad = el('button', 'background:#2563eb;color:#fff;border:0;padding:8px 12px;border-radius:8px;cursor:pointer;font-weight:600;', 'Load JSON');
    const inpFile = el('input', 'display:none;');
    inpFile.type = 'file';
    inpFile.accept = '.json,application/json,*/*';
    btnLoad.onclick = () => inpFile.click();

    const btnTest = el('button', 'background:#059669;color:#fff;border:0;padding:8px 12px;border-radius:8px;font-weight:600;opacity:.5;', 'Test 1 Item');
    const btnRun = el('button', 'background:#d97706;color:#fff;border:0;padding:8px 12px;border-radius:8px;font-weight:600;opacity:.5;', 'Run All');
    const btnStop = el('button', 'background:#dc2626;color:#fff;border:0;padding:8px 12px;border-radius:8px;font-weight:600;opacity:.5;', 'Stop');
    const btnReset = el('button', 'background:#4b5563;color:#fff;border:0;padding:8px 12px;border-radius:8px;', 'Reset');
    btnTest.disabled = btnRun.disabled = btnStop.disabled = true;

    row.append(btnLoad, inpFile, btnTest, btnRun, btnStop, btnReset);
    body.appendChild(row);

    const tzLbl = el('label', 'display:flex;align-items:center;gap:6px;margin-bottom:8px;color:#d1d5db;font-size:12px;');
    const chkFlip = el('input', '');
    chkFlip.type = 'checkbox';
    tzLbl.append(chkFlip, document.createTextNode('Flip timezone sign'));
    body.appendChild(tzLbl);

    const progEl = el('div', 'font-weight:600;color:#93c5fd;margin-bottom:6px;', 'No JSON loaded yet.');
    body.appendChild(progEl);

    const logEl = el('pre', 'margin:0;max-height:200px;overflow:auto;background:#030712;color:#e5e7eb;padding:8px;border-radius:8px;font:11px/1.35 monospace;white-space:pre-wrap;');
    body.appendChild(logEl);

    document.body.prepend(box);

    const log = (msg) => {
      logLines.push(`[${new Date().toTimeString().slice(0, 8)}] ${msg}`);
      if (logLines.length > 14) logLines.splice(0, logLines.length - 14);
      logEl.textContent = logLines.join('\n');
      logEl.scrollTop = logEl.scrollHeight;
    };

    const refreshStatus = () => {
      const email = getEmail();
      const hasApi = typeof getApi()?.setItemsTimestamp === 'function';
      acctEl.textContent = `Account: ${email || 'unknown'} | gptkApi: ${hasApi ? 'READY' : 'waiting...'}`;
      acctEl.style.color = hasApi ? '#86efac' : '#fca5a5';
    };
    refreshStatus();
    setInterval(refreshStatus, 2000);

    btnMin.onclick = () => {
      const hidden = body.style.display === 'none';
      body.style.display = hidden ? '' : 'none';
      btnMin.textContent = hidden ? 'Hide Restorer' : 'Show Restorer';
    };

    const setBtns = () => {
      const ready = !!payload && !running;
      btnTest.disabled = !ready; btnTest.style.opacity = ready ? '1' : '.5';
      btnRun.disabled = !ready; btnRun.style.opacity = ready ? '1' : '.5';
      btnStop.disabled = !running; btnStop.style.opacity = running ? '1' : '.5';
      if (payload) {
        const idx = Number(localStorage.getItem(STORAGE_KEY) || '0');
        if (armed) {
          btnRun.textContent = `CONFIRM RUN (${payload.items.length - idx})`;
          btnRun.style.background = '#16a34a';
        } else {
          btnRun.style.background = '#d97706';
          btnRun.textContent = idx > 0 && idx < payload.items.length
            ? `Resume (${idx}/${payload.items.length})`
            : `Run All (${payload.items.length})`;
        }
      }
    };

    inpFile.onchange = async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      try {
        const data = JSON.parse(await f.text());
        if (!Array.isArray(data.items) || !data.items.length) throw new Error('Invalid JSON structure');
        const email = getEmail();
        if (data.targetAccount && email && email.toLowerCase() !== data.targetAccount.toLowerCase()) {
          progEl.textContent = `BLOCKED: Wrong account (${email} != ${data.targetAccount})`;
          log(`BLOCKED: logged in as ${email}, expected ${data.targetAccount}`);
          return;
        }
        payload = data;
        armed = false;
        const idx = Number(localStorage.getItem(STORAGE_KEY) || '0');
        progEl.textContent = `Loaded ${data.items.length.toLocaleString()} fixes for ${data.targetAccount} (saved: ${idx})`;
        log(`Loaded ${f.name}: ${data.items.length} items. Ready to Test 1 Item.`);
        setBtns();
      } catch (err) {
        log(`Load error: ${err.message}`);
      }
    };

    const mapItem = (r) => ({
      dedupKey: r[0],
      timestampSec: r[3],
      timezoneSec: r[4] * (chkFlip.checked ? -1 : 1),
    });

    btnTest.onclick = async () => {
      const api = getApi();
      if (!api?.setItemsTimestamp) return log('ERROR: window.gptkApi not ready. Reload page.');
      const r = payload.items[0];
      running = true; armed = false; setBtns();
      try {
        log(`TEST: ${r[2]} | target=${r[6]}`);
        const before = await api.getItemInfo(r[1]);
        log(`BEFORE: ts=${before?.timestamp} tz=${before?.timezoneOffset} -> ${fmtTs(before?.timestamp, before?.timezoneOffset)}`);
        const req = mapItem(r);
        const res = await api.setItemsTimestamp([req]);
        log(`SENT: ${JSON.stringify(req)} | RES=${JSON.stringify(res)}`);
        await sleep(1000);
        const after = await api.getItemInfo(r[1]);
        log(`AFTER: ts=${after?.timestamp} tz=${after?.timezoneOffset} -> ${fmtTs(after?.timestamp, after?.timezoneOffset)}`);
        log('TEST_COMPLETE');
      } catch (err) {
        log(`TEST ERROR: ${err.message || err}`);
      } finally {
        running = false; setBtns();
      }
    };

    async function sendBatchSafe(api, rows) {
      try {
        await api.setItemsTimestamp(rows.map(mapItem));
        return { ok: rows.length, fail: 0 };
      } catch (err) {
        if (rows.length === 1) {
          log(`SKIP ${rows[0][2]}: ${err.message || err}`);
          return { ok: 0, fail: 1 };
        }
        log(`Batch(${rows.length}) err, splitting...`);
        await sleep(1000);
        const mid = Math.floor(rows.length / 2);
        const a = await sendBatchSafe(api, rows.slice(0, mid));
        await sleep(500);
        const b = await sendBatchSafe(api, rows.slice(mid));
        return { ok: a.ok + b.ok, fail: a.fail + b.fail };
      }
    }

    btnRun.onclick = async () => {
      const api = getApi();
      if (!api?.setItemsTimestamp) return log('ERROR: window.gptkApi not ready.');
      const email = getEmail();
      if (payload.targetAccount && email && email.toLowerCase() !== payload.targetAccount.toLowerCase()) {
        return log(`BLOCKED: wrong account ${email}`);
      }
      if (!armed) {
        armed = true;
        setBtns();
        log('Tap CONFIRM RUN to start batch update.');
        return;
      }
      armed = false;
      let idx = Number(localStorage.getItem(STORAGE_KEY) || '0');
      if (idx >= payload.items.length) idx = 0;

      running = true; stopRequested = false; setBtns();
      try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
      let totalOk = 0, totalFail = 0;
      const t0 = Date.now();
      log(`RUNNING from ${idx}/${payload.items.length}...`);

      while (idx < payload.items.length && !stopRequested) {
        const slice = payload.items.slice(idx, idx + BATCH_SIZE);
        const res = await sendBatchSafe(api, slice);
        totalOk += res.ok; totalFail += res.fail;
        idx += slice.length;
        localStorage.setItem(STORAGE_KEY, String(idx));
        const pct = ((idx / payload.items.length) * 100).toFixed(1);
        const elapsed = ((Date.now() - t0) / 1000).toFixed(0);
        progEl.textContent = `${idx.toLocaleString()} / ${payload.items.length.toLocaleString()} (${pct}%) | ok=${totalOk}, fail=${totalFail} | ${elapsed}s`;
        if (idx % 500 === 0 || idx === payload.items.length) {
          log(`Checkpoint: ${idx}/${payload.items.length} (${pct}%) ok=${totalOk} fail=${totalFail}`);
        }
        if (idx < payload.items.length && !stopRequested) await sleep(DELAY_MS);
      }

      try { await wakeLock?.release(); } catch {}
      log(stopRequested ? `PAUSED at ${idx}/${payload.items.length}.` : `ALL_DONE ok=${totalOk} fail=${totalFail}`);
      running = false; setBtns();
    };

    btnStop.onclick = () => { stopRequested = true; armed = false; log('Stopping...'); setBtns(); };
    btnReset.onclick = () => {
      localStorage.removeItem(STORAGE_KEY);
      armed = false;
      log('Progress reset to 0.');
      setBtns();
    };
  }

  setTimeout(buildUI, 1500);
})();
