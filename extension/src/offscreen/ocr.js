// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 gli autori di Pseudomania
//
// Documento offscreen (vedi OCR-CONTRATTO.md, sezione 2, e PDF-CONTRATTO.md, sezione A): OCR locale
// con Tesseract.js e trattamento dei PDF con MuPDF.js (pdf-engine.js). Tutto resta nel PC: le
// librerie, il modello «ita» e i motori WebAssembly sono file dell'estensione (src/vendor/), nessuna
// richiesta di rete.
//
// Messaggi accettati (solo con msg.target === 'pg-offscreen'):
//   ocr:image  {b64, mime, rizzoOcr?}            → {ok, data:{width, height, lines, ocrEngine}}
//   ocr:redact {b64, mime, boxes, outMime}       → {ok, data:{b64, mime}}
//   pdf:prepare / pdf:redact / pdf:restore       → vedi pdf-engine.js e PDF-CONTRATTO.md, sezione A
// Le richieste sono servite una alla volta; il worker Tesseract è unico e creato al primo uso.
// Motore OCR: se la richiesta porta `rizzoOcr: {url}` (Rizzo-PII 2.2 o successive con l'OCR, deciso
// dal service worker) le immagini sono lette da Rizzo-PII (POST /ocr su 127.0.0.1, PaddleOCR);
// se Rizzo-PII non risponde o sbaglia, la stessa immagine passa a Tesseract. Nessun'altra rete.
// Ogni risposta con OCR riporta `ocrEngine: {rizzo, tesseract, fallback}` (pagine lette da ciascuno).
// Richiede: ../vendor/tesseract/tesseract.min.js (globale Tesseract), ../shared/ocr-map.js (PG.ocrMap)
// e ../shared/rizzo.js (PG.rizzo) caricati con <script> prima di questo modulo.

import { createPdfEngine } from './pdf-engine.js';

const TARGET = 'pg-offscreen';
const MAX_OCR_SIDE = 4000; // lato massimo dell'immagine passata a Tesseract

const url = (p) => chrome.runtime.getURL(p);

/** Errore con codice da riportare nella risposta ({ok:false, error: code}). */
class OffscreenError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------- utilità

function b64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function blobToB64(blob) {
  return bytesToB64(new Uint8Array(await blob.arrayBuffer()));
}

function bytesToB64(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  return btoa(bin);
}

/** Decodifica i byte di un'immagine (orientamento EXIF applicato dal browser). */
async function decodeImage(b64, mime) {
  try {
    const bytes = b64ToBytes(b64);
    return await createImageBitmap(new Blob([bytes], { type: mime || 'application/octet-stream' }));
  } catch (e) {
    throw new OffscreenError('decode', (e && e.message) || 'immagine non decodificabile');
  }
}

// ---------------------------------------------------------------- Tesseract

let workerPromise = null;

/** Worker Tesseract unico, creato al primo uso (in caso di errore si riprova alla richiesta seguente). */
function getWorker() {
  if (!workerPromise) {
    const T = globalThis.Tesseract;
    if (!T || typeof T.createWorker !== 'function') {
      return Promise.reject(new OffscreenError('ocr', 'Tesseract non caricato'));
    }
    // corePath è una cartella: con OEM 1 (solo LSTM) tesseract.js sceglie
    // tesseract-core-simd-lstm.wasm.js o tesseract-core-lstm.wasm.js a seconda del supporto SIMD.
    // La lingua è letta da `${langPath}/ita.traineddata.gz` (gzip: true).
    workerPromise = T.createWorker('ita', 1, {
      workerPath: url('src/vendor/tesseract/worker.min.js'),
      corePath: url('src/vendor/tesseract/core'),
      langPath: url('src/vendor/tesseract/lang'),
      workerBlobURL: false,
      gzip: true,
      cacheMethod: 'none',
    }, {
      // Il modello «ita» chiede il file facoltativo ita.special-words (user_words_suffix), che non
      // esiste: Tesseract scriverebbe in console «failed to load ./ita.special-words», mostrato da
      // Chrome come errore dell'estensione. Senza effetti sul riconoscimento.
      user_words_suffix: '',
    }).catch((e) => {
      workerPromise = null;
      throw e;
    });
  }
  return workerPromise;
}

/** Righe OCR ({words:[{text,bbox,conf}]}) dal risultato di recognize con output {blocks:true}. */
function linesFromBlocks(blocks, scale) {
  const lines = [];
  const k = scale || 1;
  const sc = (b) => ({ x0: b.x0 * k, y0: b.y0 * k, x1: b.x1 * k, y1: b.y1 * k });
  for (const block of blocks || []) {
    for (const par of (block && block.paragraphs) || []) {
      for (const line of (par && par.lines) || []) {
        const words = [];
        for (const w of (line && line.words) || []) {
          const text = String((w && w.text) || '').trim();
          if (!text || !w.bbox) continue;
          words.push({ text, bbox: sc(w.bbox), conf: Number(w.confidence) || 0 });
        }
        if (words.length) lines.push({ words });
      }
    }
  }
  return lines;
}

/**
 * OCR di un'immagine già decodificata (ImageBitmap o OffscreenCanvas). Se il lato più lungo supera
 * maxSide si legge una copia ridotta e i bbox sono riportati alla scala originale.
 */
// Motore della richiesta in corso (le richieste sono in coda, una alla volta: vedi handle).
let current = { rizzoUrl: null, used: null };

/** OCR con Rizzo-PII di un canvas già pronto; null se non riesce (si ripiega su Tesseract). */
async function ocrWithRizzo(canvas, k) {
  const P = globalThis.PG;
  if (!current.rizzoUrl || !P || !P.rizzo) return null;
  try {
    const png = await canvas.convertToBlob({ type: 'image/png' });
    const client = new P.rizzo.RizzoClient(current.rizzoUrl, { timeoutMs: 180000 });
    const lines = await client.ocrImage(png, canvas.width, canvas.height);
    if (k !== 1) {
      for (const l of lines) for (const w of l.words) w.bbox = { x0: w.bbox.x0 * k, y0: w.bbox.y0 * k, x1: w.bbox.x1 * k, y1: w.bbox.y1 * k };
    }
    return lines;
  } catch (e) {
    console.warn('[Pseudomania] OCR di Rizzo-PII non riuscito, uso Tesseract:', (e && e.message) || e);
    if (current.used) current.used.fallback += 1;
    return null;
  }
}

async function ocrSource(source, maxSide) {
  const w = source.width;
  const h = source.height;
  const r = Math.min(1, (maxSide || MAX_OCR_SIDE) / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * r));
  const ch = Math.max(1, Math.round(h * r));
  const canvas = new OffscreenCanvas(cw, ch);
  const ctx = canvas.getContext('2d');
  // Fondo bianco: le parti trasparenti (PNG/WebP) diventerebbero nere per Tesseract.
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, cw, ch);
  ctx.drawImage(source, 0, 0, cw, ch);
  const k = r < 1 ? w / cw : 1;
  const viaRizzo = await ocrWithRizzo(canvas, k);
  if (viaRizzo) {
    if (current.used) current.used.rizzo += 1;
    return viaRizzo;
  }
  if (current.used) current.used.tesseract += 1;
  const worker = await getWorker();
  let res;
  try {
    // Passiamo un PNG: Leptonica nel wasm non legge tutti i formati che il browser sa decodificare.
    const png = await canvas.convertToBlob({ type: 'image/png' });
    res = await worker.recognize(png, {}, { text: false, blocks: true });
  } catch (e) {
    throw new OffscreenError('ocr', (e && e.message) || String(e));
  }
  return linesFromBlocks(res && res.data && res.data.blocks, k);
}

// ---------------------------------------------------------------- gestori

async function ocrImage(msg) {
  const bmp = await decodeImage(msg.b64, msg.mime);
  try {
    const lines = await ocrSource(bmp, MAX_OCR_SIDE);
    return { width: bmp.width, height: bmp.height, lines };
  } finally {
    bmp.close();
  }
}

async function redactImage(msg) {
  const bmp = await decodeImage(msg.b64, msg.mime);
  const outMime = msg.outMime === 'image/jpeg' ? 'image/jpeg' : 'image/png';
  try {
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = canvas.getContext('2d');
    if (outMime === 'image/jpeg') {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, bmp.width, bmp.height);
    }
    ctx.drawImage(bmp, 0, 0);
    globalThis.PG.ocrMap.drawRedactions(ctx, Array.isArray(msg.boxes) ? msg.boxes : []);
    // Sempre ri-codificata: i metadati (EXIF, ecc.) dell'originale non sopravvivono.
    const blob = await canvas.convertToBlob({ type: outMime, quality: 0.92 });
    return { b64: await blobToB64(blob), mime: blob.type || outMime };
  } finally {
    bmp.close();
  }
}

// PDF (PDF-CONTRATTO.md, sezione A): MuPDF.js in pdf-engine.js, con lo stesso worker Tesseract e la
// stessa coda seriale delle richieste OCR.
const pdfEngine = createPdfEngine({ OffscreenError, ocrSource, b64ToBytes, bytesToB64 });

const HANDLERS = {
  'ocr:image': ocrImage,
  'ocr:redact': redactImage,
  'pdf:prepare': pdfEngine['pdf:prepare'],
  'pdf:redact': pdfEngine['pdf:redact'],
  'pdf:restore': pdfEngine['pdf:restore'],
};

// ---------------------------------------------------------------- coda e messaggi

let queue = Promise.resolve();

/** Serve una richiesta (in coda dopo le precedenti) e restituisce la risposta del contratto. */
function handle(msg) {
  const run = async () => {
    const fn = msg && HANDLERS[msg.type];
    if (!fn) return { ok: false, error: 'ocr', message: 'richiesta sconosciuta: ' + (msg && msg.type) };
    const url = msg.rizzoOcr && typeof msg.rizzoOcr.url === 'string' ? msg.rizzoOcr.url : null;
    current = { rizzoUrl: url, used: { rizzo: 0, tesseract: 0, fallback: 0 } };
    try {
      const data = await fn(msg);
      const u = current.used;
      if (data && typeof data === 'object' && (u.rizzo || u.tesseract)) data.ocrEngine = u;
      return { ok: true, data };
    } catch (e) {
      return { ok: false, error: (e && e.code) || 'ocr', message: (e && e.message) || String(e) };
    } finally {
      current = { rizzoUrl: null, used: null };
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== TARGET) return false;
  handle(msg).then(sendResponse);
  return true;
});

export { OffscreenError, ocrSource, b64ToBytes, bytesToB64, handle };

globalThis.PGOffscreen = { handle };
