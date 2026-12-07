// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Prova con l'app Rizzo-PII VERA (2.2 o successive, modello e OCR), facoltativa: gira solo se la
// variabile PG_RIZZO_REALE contiene l'indirizzo dell'app, ad esempio
//   PG_RIZZO_REALE=http://127.0.0.1:5005 node --test test/e2e/rizzo-reale.test.js
// Senza la variabile il test viene saltato. Verifica testo, immagine e PDF scansionato letti
// dall'OCR di Rizzo-PII, con i dati coperti, e il ripiego su Tesseract con «Sempre nell'estensione».
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startHarness, waitFor } = require('./harness.js');

const REALE = process.env.PG_RIZZO_REALE;
const FIX = path.join(__dirname, '..', 'fixtures', 'ocr');
const PNG = fs.readFileSync(path.join(FIX, 'testo.png')); // «Mario Rossi via Roma 12 Milano» / «codice fiscale RSSMRA80A01F205X»
const SCAN = fs.readFileSync(path.join(FIX, 'scansionato.pdf')); // Giulia Bianchi, BNCGLI85M41L219K, Torino
const MODAL = 'pg-ui[data-pg-ui="modal"]';

function multipartFile(buf) {
  const s = buf.toString('latin1');
  const name = /filename="([^"]*)"/.exec(s)[1];
  const start = s.indexOf('\r\n\r\n', s.indexOf('filename=')) + 4;
  const end = s.lastIndexOf('\r\n--');
  return { name, data: buf.subarray(start, end) };
}

test('Personal edition con Rizzo-PII vero (2.2)', { skip: !REALE && 'PG_RIZZO_REALE non impostata', timeout: 600000 }, async (t) => {
  const h = await startHarness({ edition: 'personal' });
  t.after(() => h.close());
  await h.sw.evaluate((u) => chrome.storage.local.set({ rizzoUrl: u }), REALE);
  await waitFor(async () => {
    const st = await h.state();
    return st.config.rizzoUrl === REALE && st.health && st.health.ok;
  }, 30000);
  const ext = await h.context.newPage();
  await ext.goto(`chrome-extension://${h.extensionId}/src/popup/popup.html`);
  const msg = (m) => ext.evaluate((x) => chrome.runtime.sendMessage(x), m);
  const page = await h.context.newPage();
  await page.goto('https://claude.ai/new');
  await page.waitForSelector('pg-ui[data-pg-ui="status"]', { state: 'attached', timeout: 10000 });
  const tabId = await h.sw.evaluate(async () => (await chrome.tabs.query({ url: 'https://claude.ai/*' }))[0].id);
  await h.sw.evaluate((id) => globalThis.pgToggleForTab({ id }, 'toolbar'), tabId);
  await page.waitForFunction(() => {
    const e = document.querySelector('pg-ui[data-pg-ui="status"]');
    return e && e.getAttribute('data-pg-activation') === 'on';
  }, null, { timeout: 8000 });
  const uploads = () => h.apiRequests.filter((r) => r.path.endsWith('/upload'));
  const lastLog = async (action) => (await msg({ type: 'pg:localLog' })).data.filter((x) => x.action === action).pop();

  async function prepareWithTesseract(b64, type) {
    const p = await h.context.newPage();
    try {
      await p.goto(`chrome-extension://${h.extensionId}/src/offscreen/ocr.html`);
      await p.waitForFunction(() => globalThis.PGOffscreen && globalThis.PG && globalThis.PG.ocrMap, null, { timeout: 10000 });
      return await p.evaluate(async ({ b64, type }) => {
        const res = await globalThis.PGOffscreen.handle({ target: 'pg-offscreen', type, b64, mime: 'image/png', imagePolicy: 'ocr' });
        if (!res.ok) return { err: res.error };
        if (type === 'ocr:image') return { ocr: globalThis.PG.ocrMap.buildText(res.data.lines).text };
        return { text: res.data.pages.map((pg) => pg.text).join('\n'),
          ocr: res.data.pages.map((pg) => (pg.ocr ? globalThis.PG.ocrMap.buildText(pg.ocr).text : '')).join('\n') };
      }, { b64, type });
    } finally {
      await p.close();
    }
  }

  await t.test('impostazioni: versione e OCR di Rizzo-PII', async () => {
    const opt = await h.context.newPage();
    await opt.goto(`chrome-extension://${h.extensionId}/src/options/options.html`);
    await opt.waitForSelector('#rizzoInfo:not([hidden])', { timeout: 15000 });
    assert.match(await opt.textContent('#rizzoInfo'), /Rizzo-PII \d+\.\d+\.\d+\. OCR disponibile/);
    await opt.close();
  });

  await t.test('immagine: letta da Rizzo-PII, nome e codice fiscale coperti', async () => {
    const before = uploads().length;
    await page.setInputFiles('#file', { name: 'Screenshot.png', mimeType: 'image/png', buffer: PNG });
    await page.waitForSelector(MODAL, { state: 'attached', timeout: 120000 });
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    const up = await waitFor(() => (uploads().length > before ? uploads()[uploads().length - 1] : null), 10000);
    const f = multipartFile(up.buffer);
    if (process.env.PG_DUMP) fs.writeFileSync(path.join(process.env.PG_DUMP, 'reale-' + f.name), f.data);
    const r = await prepareWithTesseract(f.data.toString('base64'), 'ocr:image');
    assert.ok(!/Rossi/.test(r.ocr), r.ocr);
    assert.ok(!/RSSMRA/.test(r.ocr), r.ocr);
    // Il modello vero copre anche indirizzo e città: resta leggibile il resto del testo.
    assert.match(r.ocr, /codice fiscale/, r.ocr);
    const e = await lastLog('pseudonymize_image');
    assert.equal(e.ocr.engine, 'rizzo', JSON.stringify(e));
    assert.ok(e.counts.FULLNAME >= 1 && e.counts.CF >= 1, JSON.stringify(e.counts));
  });

  await t.test('PDF scansionato: letto da Rizzo-PII, inviato come PDF con i dati coperti', async () => {
    const before = uploads().length;
    await page.setInputFiles('#file', { name: 'scansione.pdf', mimeType: 'application/pdf', buffer: SCAN });
    const up = await waitFor(() => (uploads().length > before ? uploads()[uploads().length - 1] : null), 180000);
    const f = multipartFile(up.buffer);
    assert.equal(f.data.subarray(0, 5).toString('latin1'), '%PDF-');
    if (process.env.PG_DUMP) fs.writeFileSync(path.join(process.env.PG_DUMP, 'reale-scansione.pdf'), f.data);
    const r = await prepareWithTesseract(f.data.toString('base64'), 'pdf:prepare');
    assert.ok(!r.err, r.err);
    assert.ok(!/Bianchi/.test(r.text + r.ocr), r.text + ' | ' + r.ocr);
    assert.ok(!/BNCGLI85M41L219K/.test(r.text + r.ocr), r.text + ' | ' + r.ocr);
    assert.match(r.ocr, /codice fiscale/, r.ocr);
    const log = (await msg({ type: 'pg:localLog' })).data;
    const e = log.filter((x) => /pdf|file/.test(x.action)).pop();
    assert.ok(JSON.stringify(e).includes('"engine":"rizzo"'), JSON.stringify(e));
  });
});
