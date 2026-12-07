// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Personal edition end-to-end con l'OCR di Rizzo-PII 2.2: il Rizzo-PII finto imita la 2.2 (versione
// e OCR in /health, POST /ocr con le righe reali lette dalla 2.2 su testo.png). L'immagine va
// all'OCR di Rizzo-PII invece che a Tesseract; se Rizzo-PII sbaglia si ripiega su Tesseract; con
// «Sempre nell'estensione» Rizzo-PII non riceve immagini. Impostazioni: versione e OCR mostrati.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startHarness, waitFor } = require('./harness.js');

const PNG = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'ocr', 'testo.png')); // «Mario Rossi via Roma 12 Milano» / «codice fiscale RSSMRA80A01F205X»
const MODAL = 'pg-ui[data-pg-ui="modal"]';

function multipartFile(buf) {
  const s = buf.toString('latin1');
  const start = s.indexOf('\r\n\r\n', s.indexOf('filename=')) + 4;
  const end = s.lastIndexOf('\r\n--');
  return buf.subarray(start, end);
}

test('Personal edition: OCR con Rizzo-PII 2.2', { timeout: 240000 }, async (t) => {
  const h = await startHarness({ edition: 'personal', rizzo: { ocr: true } });
  t.after(() => h.close());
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

  /** Rilegge con Tesseract (OCR dell'estensione, senza Rizzo-PII) l'immagine arrivata «a Claude». */
  async function tesseractText(bytes) {
    const p = await h.context.newPage();
    try {
      await p.goto(`chrome-extension://${h.extensionId}/src/offscreen/ocr.html`);
      await p.waitForFunction(() => globalThis.PGOffscreen && globalThis.PG && globalThis.PG.ocrMap, null, { timeout: 10000 });
      return await p.evaluate(async (b64) => {
        const res = await globalThis.PGOffscreen.handle({ target: 'pg-offscreen', type: 'ocr:image', b64, mime: 'image/png' });
        return res.ok ? globalThis.PG.ocrMap.buildText(res.data.lines).text : 'ERRORE ' + res.error;
      }, Buffer.from(bytes).toString('base64'));
    } finally {
      await p.close();
    }
  }

  async function sendImage() {
    const before = uploads().length;
    await page.setInputFiles('#file', { name: 'Screenshot_Mario_Rossi.png', mimeType: 'image/png', buffer: PNG });
    await page.waitForSelector(MODAL, { state: 'attached', timeout: 60000 });
    await page.keyboard.press('Tab'); // da «Annulla» a «Invia l'immagine oscurata»
    await page.keyboard.press('Enter');
    const up = await waitFor(() => (uploads().length > before ? uploads()[uploads().length - 1] : null), 10000);
    const data = multipartFile(up.buffer);
    assert.ok(!data.equals(PNG), 'l\'immagine inviata non è l\'originale');
    const text = await tesseractText(data);
    assert.ok(!/Rossi/.test(text), 'nome coperto: ' + text);
    assert.ok(!/RSSMRA/.test(text), 'codice fiscale coperto: ' + text);
    assert.match(text, /Milano|Roma/, 'il resto del testo resta leggibile: ' + text);
    const log = (await msg({ type: 'pg:localLog' })).data;
    const e = log.filter((x) => x.action === 'pseudonymize_image').pop();
    assert.ok(e && e.counts && e.counts.FULLNAME >= 1 && e.counts.CF >= 1, JSON.stringify(e));
    assert.ok(!JSON.stringify(log).includes('Rossi'));
    return e;
  }

  await t.test('immagine letta dall\'OCR di Rizzo-PII: dati coperti, registro «rizzo»', async () => {
    const e = await sendImage();
    assert.equal(h.rizzo.ocrCalls, 1, 'una chiamata a POST /ocr');
    assert.equal(e.ocr.engine, 'rizzo');
  });

  await t.test('Rizzo-PII sbaglia l\'OCR: ripiego su Tesseract, dati coperti lo stesso', async () => {
    h.rizzo.opts.ocrFail = true;
    try {
      const e = await sendImage();
      assert.equal(h.rizzo.ocrCalls, 2);
      assert.equal(e.ocr.engine, 'tesseract');
      assert.equal(e.ocr.fallback, 1);
    } finally {
      h.rizzo.opts.ocrFail = false;
    }
  });

  await t.test('impostazioni: versione di Rizzo-PII, OCR disponibile e scelta del motore', async () => {
    const opt = await h.context.newPage();
    await opt.goto(`chrome-extension://${h.extensionId}/src/options/options.html`);
    await opt.waitForSelector('#rizzoInfo:not([hidden])', { timeout: 10000 });
    assert.match(await opt.textContent('#rizzoInfo'), /Rizzo-PII 2\.2\.0\. OCR disponibile/);
    assert.equal(await opt.isVisible('#ocrEngine'), true);
    assert.equal(await opt.isChecked('input[name="ocrEngine"][value="auto"]'), true, 'predefinito: automatica');
    await opt.check('input[name="ocrEngine"][value="browser"]');
    await waitFor(async () => (await h.sw.evaluate(() => chrome.storage.local.get('ocrEngine'))).ocrEngine === 'browser', 5000);
    await waitFor(async () => (await h.state()).config.ocrEngine === 'browser', 5000);
    await opt.close();
  });

  await t.test('«Sempre nell\'estensione»: Rizzo-PII non riceve immagini', async () => {
    const e = await sendImage();
    assert.equal(h.rizzo.ocrCalls, 2, 'nessuna nuova chiamata a /ocr');
    assert.equal(e.ocr.engine, 'tesseract');
  });
});
