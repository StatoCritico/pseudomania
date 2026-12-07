// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Compatibilità con Rizzo-PII 2.2 (src/shared/rizzo.js): risposte VERE dell'app 2.2.0 salvate in
// test/fixtures/rizzo-2.2/ (vedi il README della cartella): /health con versione e OCR, /analyze,
// /ocr con le righe e i riquadri per carattere, convertiti nel formato di PG.ocrMap.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const R = require('../../src/shared/rizzo.js');
const ocrMap = require('../../src/shared/ocr-map.js');

const FIX = path.join(__dirname, '..', 'fixtures', 'rizzo-2.2');
const load = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8'));

/** fetch finto: risponde con `status` e il corpo JSON indicato; registra le richieste. */
function fakeFetch(routes, seen) {
  return async (url, init) => {
    const p = new URL(url).pathname;
    if (seen) seen.push({ path: p, init });
    const r = routes[p];
    if (!r) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    if (r instanceof Error) throw r;
    const body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return new Response(body, { status: r.status || 200, headers: { 'Content-Type': 'application/json' } });
  };
}

test('/health della 2.2: stato ok, versione 2.2.0, OCR disponibile', async () => {
  const c = new R.RizzoClient('http://127.0.0.1:5005', { fetch: fakeFetch({ '/health': { body: load('health.json') } }) });
  const info = await c.info();
  assert.equal(info.state, 'ok');
  assert.equal(info.appVersion, '2.2.0');
  assert.equal(info.ocr.available, true);
  assert.ok(info.ocr.presets.includes('balanced'));
  assert.equal(await c.health(), 'ok', 'health() resta compatibile');
  assert.ok(R.versionAtLeast(info.appVersion, R.OCR_MIN_VERSION));
});

test('/health: modello in caricamento (503) e versioni vecchie senza versione né OCR', async () => {
  const h = Object.assign({}, load('health.json'), { status: 'loading', model_loaded: false });
  let c = new R.RizzoClient('http://x', { fetch: fakeFetch({ '/health': { status: 503, body: h } }) });
  assert.deepEqual(await c.info(), { state: 'loading', appVersion: '2.2.0', ocr: { available: true, presets: ['fast', 'balanced'] } });
  c = new R.RizzoClient('http://x', { fetch: fakeFetch({ '/health': { body: { status: 'ok', model_loaded: true } } }) });
  assert.deepEqual(await c.info(), { state: 'ok', appVersion: null, ocr: null });
  c = new R.RizzoClient('http://x', { fetch: fakeFetch({ '/health': { body: 'OK' } }) });
  assert.deepEqual(await c.info(), { state: 'ok', appVersion: null, ocr: null }, 'corpo non JSON');
  c = new R.RizzoClient('http://x', { fetch: fakeFetch({ '/health': new TypeError('Failed to fetch') }) });
  assert.equal((await c.info()).state, 'down');
});

test('versionAtLeast', () => {
  assert.equal(R.versionAtLeast('2.2.0', '2.2.0'), true);
  assert.equal(R.versionAtLeast('2.10.1', '2.2.0'), true);
  assert.equal(R.versionAtLeast('3.0.0', '2.2.0'), true);
  assert.equal(R.versionAtLeast('2.1.0', '2.2.0'), false);
  assert.equal(R.versionAtLeast('1.5.0', '2.2.0'), false);
  assert.equal(R.versionAtLeast(null, '2.2.0'), false);
});

test('/analyze della 2.2: stesso formato di prima (segmenti con i valori, offset coerenti)', async () => {
  const text = 'Il sig. Mario Rossi, codice fiscale RSSMRA80A01H501U, IBAN IT60X0542811101000000123456.';
  const seen = [];
  const c = new R.RizzoClient('http://x', { fetch: fakeFetch({ '/analyze': { body: load('analyze.json') } }, seen) });
  const dets = await c.analyzeText('  ' + text);
  const body = JSON.parse(seen[0].init.body);
  assert.deepEqual(body.exclude_tags, []);
  assert.equal(body.include_mapping, true);
  assert.deepEqual(dets.map((d) => [d.label, d.value]), [['CF', 'RSSMRA80A01H501U'], ['IBAN', 'IT60X0542811101000000123456']]);
  for (const d of dets) assert.equal(('  ' + text).slice(d.start, d.end), d.value, 'offset sul testo originale');
});

test('/ocr della 2.2 → righe di ocrMap: stesse parole, riquadri dentro l\'immagine e nell\'ordine', () => {
  const j = load('ocr-testo.json');
  const [w, h] = j.size_png;
  const lines = R.ocrPageToLines(j.pages[0], w, h);
  const { text, words } = ocrMap.buildText(lines);
  assert.equal(text, 'Mario Rossi via Roma 12 Milano\ncodice fiscale RSSMRA80A01F205X');
  for (const wd of words) {
    assert.ok(wd.bbox.x0 >= 0 && wd.bbox.x1 <= w && wd.bbox.y0 >= 0 && wd.bbox.y1 <= h, wd.text + ' dentro l\'immagine');
    assert.ok(wd.bbox.x1 > wd.bbox.x0 && wd.bbox.y1 > wd.bbox.y0);
    assert.ok(wd.conf > 90 && wd.conf <= 100, 'confidenza in centesimi come Tesseract');
  }
  const byText = Object.fromEntries(words.map((x) => [x.text, x.bbox]));
  assert.ok(byText.Mario.x1 <= byText.Rossi.x0 + 2, 'Mario prima di Rossi');
  assert.ok(byText.codice.y0 > byText.Mario.y1 - 5, 'seconda riga sotto la prima');
  // Il codice fiscale viene dopo «fiscale» sulla stessa riga.
  assert.ok(byText.RSSMRA80A01F205X.x0 >= byText.fiscale.x1);
  assert.ok(Math.abs(byText.RSSMRA80A01F205X.y0 - byText.codice.y0) < 5);
  // I riquadri di ocrMap per uno span: coprono solo «Mario Rossi».
  const start = text.indexOf('Mario Rossi');
  const boxes = ocrMap.boxesForSpans(words, [{ start, end: start + 11, tag: '[FULLNAME_1]' }], { width: w, height: h });
  assert.ok(boxes.length >= 1);
  assert.ok(Math.max(...boxes.map((b) => b.x1)) < byText.via.x0 + 5, '«via» non è coperta');
});

test('ocrPageToLines: senza riquadri per carattere divide la riga in proporzione; righe vuote o storte scartate', () => {
  const page = {
    size: [100, 50],
    lines: [
      { text: 'ab cd', score: 0.5, box: [0, 0, 50, 10], chars: null },
      { text: '   ', score: 1, box: [0, 20, 50, 30] },
      { text: 'x', score: 1, box: [10, 10, 5, 20] },
      { text: 'ef', score: 2, box: [0, 30, 20, 40], chars: [[0, 30, 10, 40]] },
    ],
  };
  const lines = R.ocrPageToLines(page, 200, 100); // immagine al doppio dei punti
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0].words.map((x) => x.text), ['ab', 'cd']);
  assert.deepEqual(lines[0].words[0].bbox, { x0: 0, y0: 0, x1: 40, y1: 20 });
  assert.deepEqual(lines[0].words[1].bbox, { x0: 60, y0: 0, x1: 100, y1: 20 });
  assert.equal(lines[0].words[0].conf, 50);
  assert.equal(lines[1].words[0].conf, 100, 'confidenza limitata a 100');
  assert.deepEqual(lines[1].words[0].bbox, { x0: 0, y0: 60, x1: 40, y1: 80 }, 'chars di lunghezza sbagliata: riga divisa in proporzione');
  assert.throws(() => R.ocrPageToLines({ lines: [] }, 10, 10), /dimensioni/);
});

test('ocrImage: POST /ocr multipart con lines=1 e mode=force, righe in pixel dell\'immagine inviata', async () => {
  const j = load('ocr-testo.json');
  const seen = [];
  const c = new R.RizzoClient('http://127.0.0.1:5005', { fetch: fakeFetch({ '/ocr': { body: j } }, seen) });
  const lines = await c.ocrImage(new Uint8Array([137, 80, 78, 71]), j.size_png[0], j.size_png[1]);
  assert.equal(seen[0].path, '/ocr');
  const fd = seen[0].init.body;
  assert.equal(fd.get('lines'), '1');
  assert.equal(fd.get('mode'), 'force');
  assert.equal(fd.get('file').type, 'image/png');
  assert.equal(ocrMap.buildText(lines).text.split('\n')[0], 'Mario Rossi via Roma 12 Milano');
});

test('ocrImage: errori di Rizzo-PII (modelli OCR mancanti, servizio giù) → DetectorError', async () => {
  let c = new R.RizzoClient('http://x', { fetch: fakeFetch({ '/ocr': { status: 503, body: { error: 'Modelli OCR non installati', code: 'ocr_missing' } } }) });
  await assert.rejects(c.ocrImage(new Uint8Array(1), 10, 10), (e) => e instanceof R.DetectorError);
  c = new R.RizzoClient('http://x', { fetch: fakeFetch({ '/ocr': { body: { pages: [] } } }) });
  await assert.rejects(c.ocrImage(new Uint8Array(1), 10, 10), (e) => e instanceof R.DetectorError);
});
