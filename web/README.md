# Taxonymous in the browser

The whole app inside a web page: the workspace UI (`ui/`) over the app's own Python (the
engine and its server, `src/taxonymous`) running in Pyodide. A one-time, checked download,
then everything works offline, and nothing you add leaves the computer.

    uv run python web/build.py      # builds the UI, fetches pinned files once, builds dist/
    uv run python web/serve.py      # then open http://127.0.0.1:8800

Deploy (Cloudflare Pages, static; `_headers` carries the content-security policy):

    npx wrangler pages deploy web/dist --project-name taxonymous --branch main   # https://taxonymous.pages.dev

The site's root is the landing page (`landing/`); the app is at `app/`, with its service worker
scoped there. `landing/sw.js` only exists for browsers set up before the app moved: it clears
that old install and unregisters itself.

## How it fits together

- **The page** (`static/boot.js`): setup, your Taxonymous file and the engines, as the UI's
  "host" (`ui/src/workspace/host.ts`): it reports what stage things are at and does what the UI
  asks. Everything you see is the workspace UI: its start screen (`Start.tsx`: guided setup, `Setup.tsx`, on a first visit; open your file after), then the
  workspace with your file in the top bar (`FileControls.tsx`). The UI talks to "the server" as it always does (`/api/...`): the service
  worker (`static/sw.js`) hands each request to the page, and the page to the home engine.
- **The home engine** (`engine/home.py`, a worker): the app's server, `taxonymous.api`
  unchanged, over a workspace in memory, each request run as an ASGI call. FastAPI and
  Starlette are bundled as wheels at the versions the app pins. No threads in a browser
  worker: the app's job queue runs as tasks on the worker's event loop.
- **Cleaning lanes** (`engine/lane.py`, a worker each, as many as the app would use): a job
  takes the files it reads (profile, document, boxes, outputs to check again) to a lane and
  brings the document's outputs back.
- **OCR, barcodes, the vault's lock** (`engine/bridge.py`, `static/bridge.js`): synchronous
  calls from an engine to the page, which waits on shared memory (cross-origin isolation:
  `_headers`, and the service worker's headers on what it serves). Tesseract (tesseract.js,
  the same tessdata_fast model as natively) on a pool shared by every engine; PaddleOCR v5
  (`static/paddle-worker.js`, on the graphics card through WebGPU when there is one) in the
  Mac's Vision's place; ZXing (zxing-wasm) for barcodes. OCR is asked for and collected in
  two calls (`ocr_submit` answers at once with a ticket for each read, `ocr_collect` waits
  for one), so the page reads while the engine renders the next pages; a read that either
  engine may take (a text page's check) goes to whichever is free.
- **`?profile`** on the app's address prints where each job's time went to the console: in
  the engine by step (`engine/steps.py`; `?profile=calls` by function) and in the page (reads
  by engine, barcodes). Nothing of a document is in it.
- **Barcodes** are looked for in workers of their own (`static/barcode-worker.js`), asked for
  and collected like OCR, so the engine works on while a page is looked over.
- **The vault** is held by the page and lent to one engine at a time, as the app's lanes
  share the vault file: a value gets the same label whichever engine sees it first.

## Your Taxonymous file

Your profile and the vault (each label and the real value it stands for) live in one file
you keep where you like (`static/keyfile.js`). The page reads it into memory when you open
it. In Chrome and Edge it then saves itself in place a moment after anything in it changes
(a new file once you've chosen where it goes with Save…; an opened one once you've let the
page write to it, which Chrome asks as you open it), and the top bar says "Saved". In Safari
and Firefox a save is a download, so you save when you choose, and the bar says when you last
did. Nothing is kept in the browser (no localStorage, IndexedDB or file
system storage; the cache holds only the app's own files). By default it's protected with a
passphrase: AES-256-GCM, the key from PBKDF2-SHA-256 with 600,000 rounds, all WebCrypto.

Documents are only ever in the page: close it and they're gone (your originals are wherever
they were).

## Measured (this Mac, Chrome)

The synthetic corpus (35 documents) cleaned and checked: 35 of 35 pass, labels as the Mac
app's; 125 s with two lanes (the Mac app: 64 s). PaddleOCR alone missed details Tesseract
caught, and docTR in Tesseract's place was no faster; the time left is mostly checking every
page with the second engine on the graphics card.

After the speed pass of 2026-12-04 (an M4 Pro, one document at a time): 30 pages of text
57 s → 18 s; the same with a logo on every page 74 s → 22 s; 10 scanned pages 46 s → 25 s;
10 tilted scanned pages 63 s → 25 s. Scans now wait on the second engine (two reads a page,
one at a time: about 1.2 s each on a graphics card, 6.7 s without one).

After the second pass of 2026-12-25: 30 pages of text 18 s → 13 s, with a logo 22 s → 16 s;
scans 25 s → 23 s.
