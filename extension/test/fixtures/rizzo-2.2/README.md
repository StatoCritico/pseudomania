# Risposte reali di Rizzo-PII 2.2.0

Catturate il 6/12/2026 dall'app Rizzo-PII 2.2.0 (sorgente del tag `v2.2.0`, OCR con i modelli
PaddleOCR ufficiali di `scripts/fetch_ocr_models.py`), usate da `test/unit/rizzo-22.test.js` e
dal Rizzo-PII finto di `dev/mock-rizzo/` per l'endpoint `/ocr`.

- `health.json`: `GET /health` (nome del modello e cartella dei modelli OCR resi generici).
- `ocr-testo.json`: `POST /ocr` con `lines=1`, `mode=force` sull'immagine
  `test/fixtures/ocr/testo.png` ricodificata come fa il canvas dell'estensione (PNG senza dpi
  dichiarati: 1100×188 px = 825×141 punti). `size_png` è aggiunto qui: le dimensioni del PNG inviato.
- `analyze.json`: `POST /analyze` JSON su un testo di prova. Il modello NER era sostituito da uno
  finto (nessuna entità): le entità sono quelle della rete regex+checksum di Rizzo-PII.

Tutti i dati sono sintetici.
