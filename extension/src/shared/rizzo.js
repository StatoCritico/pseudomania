// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 gli autori di Pseudomania
//
// Personal edition: client di Rizzo-PII desktop (http://127.0.0.1:5005) e pipeline di rilevamento.
// Porting di server/pseudogate/detector.py e di parte di pseudonymizer.py.
//
// Formato (verificato dall'agente server sul sorgente di Rizzo-PII, src/app/app.py):
//   POST /analyze JSON {"text", "exclude_tags":[...], "include_mapping": true}
//        oppure multipart: campo "file" + "exclude_tags" (CSV) + "include_mapping"
//   200 → {"segments":[{"t"} | {"label","ph","src","validated","t"}], "source_text"?, ...}
//   400 → {"error"}   GET /health → 200 | 503 (modello in caricamento); dalla 2.0 anche
//        app_version, dalla 2.2 ocr {available, presets}
//   POST /ocr (2.2) multipart: "file" + "lines"=1 → {pages:[{size:[w,h] punti, lines:[{text, score,
//        box, chars}]}]}: OCR locale (PaddleOCR) usato al posto di Tesseract quando c'è
//   Rizzo fa text.strip(): gli offset dei segmenti valgono sul testo senza spazi iniziali.

(function (root) {
  'use strict';
  const PG = (root.PG = root.PG || {});

  // Separatore fra frammenti (celle, paragrafi) analizzati insieme: "|" impedisce alle regex di
  // Rizzo di unire contenuti di celle diverse in un'unica entità (come nel server).
  const UNIT_SEP = '\n\n|\n\n';

  class DetectorError extends Error {
    constructor(code, message) {
      super(message || code);
      this.code = code; // detector_down | detector_rejected | cors
    }
  }

  /** Ricostruisce gli offset dai segmenti (che coprono tutto il testo, in ordine). */
  function segmentsToDetections(segments, stripped, offset) {
    const out = [];
    let pos = 0;
    let consistent = true;
    for (const seg of segments) {
      const t = seg.t;
      if ('label' in seg) {
        if (t == null) throw new DetectorError('detector_down', 'Rizzo-PII non ha restituito i valori delle entità (include_mapping disattivato?).');
        if (stripped.slice(pos, pos + t.length) !== t) {
          consistent = false;
          break;
        }
        out.push({ start: offset + pos, end: offset + pos + t.length, label: seg.label, value: t });
      } else if (t != null && stripped.slice(pos, pos + t.length) !== t) {
        consistent = false;
        break;
      }
      pos += (t || '').length;
    }
    if (consistent && pos === stripped.length) return out;
    // Ripiego prudente: ricerca sequenziale dei valori.
    const res = [];
    let cursor = 0;
    for (const seg of segments) {
      if (!('label' in seg)) continue;
      const t = seg.t || '';
      let i = stripped.indexOf(t, cursor);
      if (i < 0) i = stripped.indexOf(t);
      if (i < 0) continue;
      res.push({ start: offset + i, end: offset + i + t.length, label: seg.label, value: t });
      cursor = i + t.length;
    }
    return res;
  }

  /**
   * Una pagina di POST /ocr (Rizzo-PII 2.2: righe con il riquadro di ogni carattere, in punti della
   * pagina) → righe {words:[{text, bbox, conf}]} in pixel di un'immagine width×height. Le parole sono
   * le sequenze senza spazi della riga; il riquadro della parola è l'unione dei riquadri dei suoi
   * caratteri. Senza riquadri per carattere la riga si divide in proporzione al numero di caratteri.
   */
  function ocrPageToLines(page, width, height) {
    const size = page && Array.isArray(page.size) ? page.size : null;
    if (!size || !(size[0] > 0) || !(size[1] > 0)) throw new DetectorError('detector_down', 'Risposta OCR di Rizzo-PII senza dimensioni della pagina.');
    const kx = (Number(width) || size[0]) / size[0];
    const ky = (Number(height) || size[1]) / size[1];
    const box = (b) => ({ x0: b[0] * kx, y0: b[1] * ky, x1: b[2] * kx, y1: b[3] * ky });
    const okBox = (b) => Array.isArray(b) && b.length === 4 && b.every((n) => typeof n === 'number' && Number.isFinite(n)) && b[2] > b[0] && b[3] > b[1];
    const lines = [];
    for (const ln of Array.isArray(page.lines) ? page.lines : []) {
      const text = String((ln && ln.text) || '');
      if (!text.trim() || !okBox(ln.box)) continue;
      const conf = Math.round(Math.max(0, Math.min(1, Number(ln.score) || 0)) * 100);
      const chars = Array.isArray(ln.chars) && ln.chars.length === text.length && ln.chars.every(okBox) ? ln.chars : null;
      const words = [];
      const re = /\S+/g;
      let m;
      while ((m = re.exec(text))) {
        let b;
        if (chars) {
          const cs = chars.slice(m.index, m.index + m[0].length);
          b = [Math.min(...cs.map((c) => c[0])), Math.min(...cs.map((c) => c[1])), Math.max(...cs.map((c) => c[2])), Math.max(...cs.map((c) => c[3]))];
        } else {
          const w = (ln.box[2] - ln.box[0]) / text.length;
          b = [ln.box[0] + w * m.index, ln.box[1], ln.box[0] + w * (m.index + m[0].length), ln.box[3]];
        }
        words.push({ text: m[0], bbox: box(b), conf });
      }
      if (words.length) lines.push({ words });
    }
    return lines;
  }

  /** true se la versione `v` (es. «2.2.0») è almeno `min`. */
  function versionAtLeast(v, min) {
    if (typeof v !== 'string') return false;
    const a = v.split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
    const b = String(min).split('.').map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
    }
    return true;
  }

  /** Ordina e scarta le sovrapposizioni (vince la più lunga). */
  function clean(dets) {
    const out = [];
    const sorted = [...dets].sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
    for (const d of sorted) {
      if (d.end <= d.start) continue;
      if (out.length && d.start < out[out.length - 1].end) continue;
      out.push(d);
    }
    return out;
  }

  class RizzoClient {
    /**
     * @param {string} baseUrl  es. http://127.0.0.1:5005
     * @param {{fetch?:Function, excludeTags?:string[], batchChars?:number, timeoutMs?:number}} [o]
     */
    constructor(baseUrl, o) {
      o = o || {};
      this.base = String(baseUrl || 'http://127.0.0.1:5005').replace(/\/+$/, '');
      this.fetch = o.fetch || ((...a) => root.fetch(...a));
      this.exclude = o.excludeTags || [];
      this.batchChars = o.batchChars || 200000;
      this.timeoutMs = o.timeoutMs || 600000;
    }

    async _fetch(path, init, timeoutMs) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs || this.timeoutMs);
      try {
        return await this.fetch(this.base + path, Object.assign({}, init, { signal: ctrl.signal }));
      } finally {
        clearTimeout(timer);
      }
    }

    /**
     * Stato del servizio locale: ok | loading (503, modello in caricamento) | cors (risponde ma
     * rifiuta l'origine dell'estensione) | down.
     */
    async health() {
      return (await this.info()).state;
    }

    /**
     * Stato e caratteristiche del servizio locale (GET /health):
     * {state, appVersion: '2.2.0'|null, ocr: {available, presets}|null}.
     * Le versioni precedenti alla 2.0 non dicono la versione; la 2.2 aggiunge l'OCR (`ocr`).
     */
    async info() {
      const out = { state: 'down', appVersion: null, ocr: null };
      let r;
      try {
        r = await this._fetch('/health', { method: 'GET' }, 8000);
      } catch (e) {
        // Un servizio lento (modello occupato su CPU) non è un rifiuto CORS: il timeout non va
        // scambiato per un blocco dell'origine.
        if (e && e.name === 'AbortError') return out;
        try {
          await this._fetch('/health', { method: 'GET', mode: 'no-cors' }, 3000);
          out.state = 'cors'; // la richiesta «opaca» passa: il servizio c'è, ma blocca CORS
        } catch (__) { /* down */ }
        return out;
      }
      out.state = r.ok ? 'ok' : r.status === 503 ? 'loading' : 'down';
      try {
        const j = await r.json();
        if (j && typeof j.app_version === 'string') out.appVersion = j.app_version;
        if (j && j.ocr && typeof j.ocr === 'object') {
          out.ocr = {
            available: j.ocr.available === true,
            presets: Array.isArray(j.ocr.presets) ? j.ocr.presets.filter((x) => typeof x === 'string') : [],
          };
        }
      } catch (_) { /* corpo non JSON: versioni molto vecchie o servizio diverso */ }
      return out;
    }

    /**
     * OCR di un'immagine PNG con Rizzo-PII 2.2 o successive (POST /ocr, lines=1), tutto sul PC.
     * Restituisce le righe nel formato di PG.ocrMap.buildText, in pixel dell'immagine inviata.
     */
    async ocrImage(png, width, height) {
      const fd = new FormData();
      fd.append('file', png instanceof Blob ? png : new Blob([png], { type: 'image/png' }), 'pagina.png');
      fd.append('lines', '1');
      fd.append('mode', 'force');
      const r = await this._post('/ocr', { body: fd });
      const data = await this._handle(r);
      const page = data && Array.isArray(data.pages) ? data.pages[0] : null;
      if (!page) throw new DetectorError('detector_down', 'Rizzo-PII non ha restituito la pagina letta con l\'OCR.');
      return ocrPageToLines(page, width, height);
    }

    async _handle(r) {
      if (r.status === 200) return r.json();
      let msg = '';
      try {
        msg = (await r.json()).error || '';
      } catch (_) { /* nessun corpo JSON */ }
      if (r.status === 400 || r.status === 422) throw new DetectorError('detector_rejected', msg || 'Rizzo-PII ha rifiutato il contenuto.');
      throw new DetectorError('detector_down', `Rizzo-PII ha risposto HTTP ${r.status}`);
    }

    async _post(path, init) {
      try {
        return await this._fetch(path, Object.assign({ method: 'POST' }, init));
      } catch (e) {
        const state = await this.health();
        throw new DetectorError(state === 'cors' ? 'cors' : 'detector_down', String(e && e.message));
      }
    }

    /** Entità nel testo, con offset riferiti al testo originale (non «strippato»). */
    async analyzeText(text) {
      if (!text.trim()) return [];
      if (text.length <= this.batchChars) return this._analyzeOne(text, 0);
      const out = [];
      let start = 0;
      while (start < text.length) {
        let end = Math.min(text.length, start + this.batchChars);
        if (end < text.length) {
          const cut = Math.max(text.lastIndexOf('\n', end), text.lastIndexOf(' ', end));
          if (cut > start) end = cut;
        }
        out.push(...(await this._analyzeOne(text.slice(start, end), start)));
        start = end;
      }
      return out;
    }

    async _analyzeOne(text, base) {
      if (!text.trim()) return [];
      const lead = text.length - text.replace(/^\s+/, '').length;
      const r = await this._post('/analyze', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, exclude_tags: this.exclude, include_mapping: true }),
      });
      const data = await this._handle(r);
      return segmentsToDetections(data.segments || [], text.trim(), base + lead);
    }

    /** Estrazione del testo + rilevamento fatti da Rizzo (PDF). */
    /**
     * Ripristino di un PDF con l'impaginazione originale (POST /restore/pdf, versioni di
     * Rizzo-PII che lo offrono). Restituisce null se il servizio non ha questa funzione.
     */
    async restorePdf(filename, bytes, mapping) {
      const fd = new FormData();
      fd.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
      fd.append('mapping', JSON.stringify(mapping));
      const r = await this._post('/restore/pdf', { body: fd });
      if (r.status === 404 || r.status === 405) return null;
      if (r.status !== 200) await this._handle(r);
      return new Uint8Array(await r.arrayBuffer());
    }

    async analyzeFile(filename, bytes, mime) {
      const fd = new FormData();
      fd.append('file', new Blob([bytes], { type: mime || 'application/octet-stream' }), filename);
      fd.append('exclude_tags', this.exclude.join(','));
      fd.append('include_mapping', 'true');
      const r = await this._post('/analyze', { body: fd });
      const data = await this._handle(r);
      let source = data.source_text;
      if (source == null) source = (data.segments || []).map((s) => s.t || '').join('');
      return { text: source, detections: segmentsToDetections(data.segments || [], source, 0) };
    }
  }

  /**
   * Rileva su più frammenti con UNA chiamata: unisce con UNIT_SEP, poi riparte le entità per
   * frammento (porting di Pseudonymizer.detect_units). `detect(text)` restituisce entità già pulite.
   */
  async function detectUnits(units, detect, allowlist) {
    const offsets = [];
    let pos = 0;
    for (const u of units) {
      offsets.push(pos);
      pos += u.length + UNIT_SEP.length;
    }
    const big = units.join(UNIT_SEP);
    const found = await detect(big);
    const perUnit = units.map(() => []);
    for (const d of found) {
      let i = 0;
      while (i + 1 < offsets.length && offsets[i + 1] <= d.start) i++;
      while (i < units.length && offsets[i] < d.end) {
        const uStart = offsets[i];
        const uEnd = uStart + units[i].length;
        const s = Math.max(d.start, uStart);
        const e = Math.min(d.end, uEnd);
        if (e > s) {
          const val = big.slice(s, e);
          if (val.trim()) {
            const lead = val.length - val.replace(/^\s+/, '').length;
            const trail = val.length - val.replace(/\s+$/, '').length;
            perUnit[i].push({ start: s - uStart + lead, end: e - uStart - trail, label: d.label, value: val.trim() });
          }
        }
        i++;
      }
    }
    return units.map((u, i) => (perUnit[i].length && allowlist ? clean(allowlist.filter(u, perUnit[i])) : perUnit[i]));
  }

  function applyReplacements(text, reps) {
    let out = '';
    let pos = 0;
    for (const r of [...reps].sort((a, b) => a.start - b.start)) {
      out += text.slice(pos, r.start) + r.tag;
      pos = r.end;
    }
    return out + text.slice(pos);
  }

  const api = { RizzoClient, DetectorError, segmentsToDetections, ocrPageToLines, versionAtLeast, clean, detectUnits, applyReplacements, UNIT_SEP, OCR_MIN_VERSION: '2.2.0' };
  PG.rizzo = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
