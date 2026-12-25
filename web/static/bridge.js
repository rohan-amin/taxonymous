// The main page's side of the engines' synchronous calls. An engine (Python, in its worker)
// calls OCR, the barcode reader and the vault's lock as ordinary functions; its worker posts
// the work here and waits on shared memory of its own (a channel); the work runs here and
// the answer is written back, which wakes that engine.
//
// OCR is asked for in two steps, so the engine isn't kept waiting while a page is read: it
// hands over a picture and the reads it wants of it (ocr_submit, answered at once with a
// ticket for each), goes on rendering the next pages, and comes back for each read in turn
// (ocr_collect, answered when that read is done). The reads run on a pool of Tesseract
// workers and on the second engine (Paddle), shared by every engine, a read at a time each.
// A page's barcodes are looked for the same way (barcodes_submit, barcodes_collect), in workers of
// their own (barcode-worker.js): a tenth of a second a page, off this thread.
"use strict";

const BRIDGE = (() => {
  const SIZE = 64 * 2 ** 20;  // the longest answer: one read of a page, as text
  // one per engine: [state: 0 waiting / 1 answered, length], and the answer
  const channel = () => ({ ctrl: new Int32Array(new SharedArrayBuffer(8)), data: new Uint8Array(new SharedArrayBuffer(SIZE)) });
  const handlers = {};  // more calls the page answers (the vault's lock: app.js)
  const HEADER = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
  const EITHER = "any:";  // a read by whichever engine is free (ocr.py `either`), then Tesseract's modes
  // Tesseract workers: a core left for the page up to 8 cores (6 at most), two left above that
  // (12 at most), and never more than the memory has room for (about 100 MB each)
  const CORES = navigator.hardwareConcurrency || 2;
  const POOL = Math.max(1, Math.min(CORES <= 8 ? Math.min(6, CORES - 1) : Math.min(12, CORES - 2),
                                    Math.floor((navigator.deviceMemory || 8) * 1.5)));
  // reads an engine may have waiting or running here: enough that no worker waits for the
  // engine to render its next page, few enough that a long document's pictures aren't all here
  const AHEAD = Math.min(24, 2 * POOL + 4);
  let pool = null;
  // what the page has done for the engines, for ?profile: each kind's count and seconds
  // (a read's seconds are its own: several run at once)
  let counts = {};
  const count = (kind, since) => {
    const c = (counts[kind] ||= { n: 0, seconds: 0 });
    c.n++;
    c.seconds += (performance.now() - since) / 1000;
  };
  let paddle = null;  // the second engine (paddle-worker.js), one page at a time
  let paddleNext = 0;
  const paddleWaiting = new Map();
  const asText = (tsv) => tsv.split("\n").slice(1).map((r) => r.split("\t")[11] || "").join(" ");

  // a read is a job: {png, tsv, owner, resolve, reject}, with `psm` (Tesseract's mode) or
  // `passes` (a read by either engine: Tesseract's modes for it). Each engine has a queue of
  // its own, and the reads either may take wait in a third: an engine with nothing of its
  // own to do takes the next of those. A stopped engine's waiting reads are dropped (forget).
  const tessQueue = [];
  const paddleQueue = [];
  const eitherQueue = [];

  let paddleBusy = false;
  function paddlePump() {
    if (paddleBusy) return;
    const job = paddleQueue.shift() || eitherQueue.shift();
    if (!job) return;
    if (!paddle) {
      paddle = new Worker("paddle-worker.js");
      paddle.onmessage = (e) => {
        const { id, tsv, error } = e.data;
        const w = paddleWaiting.get(id);
        paddleWaiting.delete(id);
        count("paddle reads", w.since);
        paddleBusy = false;
        paddlePump();
        if (error) w.reject(new Error(error)); else w.resolve(w.tsv ? tsv : asText(tsv));
      };
    }
    paddleBusy = true;
    const id = paddleNext++;
    paddleWaiting.set(id, job);
    job.since = performance.now();
    paddle.postMessage({ id, png: job.png });  // a copy: the picture may have other reads to come
  }

  // Tesseract: each worker takes the next read when it's free (a worker's layout mode is set
  // before each read, so it only ever has one). Only what is asked for is made: its other
  // outputs (every symbol's choices, hOCR) took a quarter of a read's time.
  function ocrPool() {
    if (!pool) {
      pool = Promise.all(Array.from({ length: POOL }, () => Tesseract.createWorker("eng", 1, {
        workerPath: "ocr/worker.min.js", corePath: "ocr/", langPath: "ocr/", gzip: false,
        workerBlobURL: false, cacheMethod: "none",  // nothing kept in the browser
      }))).then((ws) => { ws.forEach((w) => { w.idle = true; }); return ws; });
    }
    return pool;
  }
  async function pump() {
    for (const w of await ocrPool()) {
      if (!w.idle) continue;
      const job = tessQueue.shift() || eitherQueue.shift();
      if (!job) return;
      w.idle = false;
      (async () => {
        try {
          const image = new Blob([job.png], { type: "image/png" });
          const reads = [];
          for (const psm of job.passes || [job.psm]) {
            const since = performance.now();
            await w.setParameters({ tessedit_pageseg_mode: psm });
            const r = await w.recognize(image, {}, { tsv: job.tsv, text: !job.tsv, blocks: false, hocr: false });
            let t = job.tsv ? r.data.tsv : r.data.text;
            if (job.tsv && !t.startsWith("level")) t = HEADER + "\n" + t;  // as the command-line tool gives it
            reads.push(t);
            count("tesseract reads", since);
          }
          job.resolve(reads.join("\n"));
        } catch (e) {
          job.reject(e);
        }
        w.idle = true;
        pump();
      })();
    }
  }

  // one read of a picture, by the engine its psm names
  function read(psm, png, tsv, owner) {
    return new Promise((resolve, reject) => {
      const job = { png, tsv, owner, resolve, reject };
      if (psm.startsWith(EITHER)) {
        job.passes = psm.slice(EITHER.length).split("+");
        eitherQueue.push(job);
        paddlePump();
        pump();
      } else if (psm === "vision") {
        paddleQueue.push(job);
        paddlePump();
      } else {
        job.psm = psm;
        tessQueue.push(job);
        pump();
      }
    });
  }

  // barcodes: a page's grey pixels to the next free worker (two, one on a small computer)
  const barcodeQueue = [];
  let barcoders = null;
  function barcodePump() {
    if (!barcoders) {
      barcoders = Array.from({ length: CORES <= 4 ? 1 : 2 }, () => {
        const w = new Worker("barcode-worker.js");
        const finish = (settle) => {
          const job = w.job;
          w.job = null;
          count("barcode reads", job.since);
          settle(job);
          barcodePump();
        };
        w.onmessage = (e) => finish((job) => (e.data.error ? job.reject(new Error(e.data.error)) : job.resolve(e.data.found)));
        w.onerror = (e) => { if (w.job) finish((job) => job.reject(new Error(e.message || "the barcode reader stopped"))); };
        return w;
      });
    }
    for (const w of barcoders) {
      if (w.job) continue;
      const job = barcodeQueue.shift();
      if (!job) return;
      w.job = job;
      job.since = performance.now();
      w.postMessage({ grey: job.grey, width: job.width, height: job.height, formats: job.formats }, [job.grey.buffer]);
    }
  }

  // the reads asked for and not yet collected: ticket -> {owner, result}
  const tickets = new Map();
  let nextTicket = 1;
  // one picture and the reads wanted of it: a ticket for each, at once
  function ocr_submit({ psms, tsv }, blobs, owner) {
    const ids = psms.map((psm) => {
      const result = read(psm, blobs[0], tsv, owner);
      result.catch(() => {});  // reported when it's collected
      tickets.set(nextTicket, { owner, result });
      return nextTicket++;
    });
    return { ids, window: AHEAD };
  }
  // a page's barcodes, from its grey pixels as they are: a ticket, at once
  function barcodes_submit({ formats, width, height }, blobs, owner) {
    const result = new Promise((resolve, reject) => {
      barcodeQueue.push({ grey: blobs[0], width, height, formats, owner, resolve, reject });
      barcodePump();
    });
    result.catch(() => {});  // reported when it's collected
    tickets.set(nextTicket, { owner, result });
    return { id: nextTicket++ };
  }
  // a read (OCR's or a barcode search), when it's done
  function collect({ id }) {
    const t = tickets.get(id);
    tickets.delete(id);
    if (!t) throw new Error("no such read");
    return t.result;
  }
  // a read no one will collect (a cleaning that stopped): its answer isn't kept
  function drop({ id }) {
    tickets.delete(id);
    return null;
  }

  async function answer(channel, { kind, payload, blobs }) {
    const { ctrl, data } = channel;
    let result;
    const since = performance.now();
    try {
      const calls = { ocr_submit, ocr_collect: collect, barcodes_submit, barcodes_collect: collect, barcodes_drop: drop, ...handlers };
      result = { ok: await calls[kind](JSON.parse(payload), blobs, channel) };
    } catch (e) {
      result = { error: String(e) };
    }
    count(`${kind} calls`, since);
    if (channel.dead) return;  // its engine was stopped: no one is waiting for this
    const bytes = new TextEncoder().encode(JSON.stringify(result));
    if (bytes.length > SIZE) throw new Error("answer too long for the bridge");
    data.set(bytes);
    Atomics.store(ctrl, 1, bytes.length);
    Atomics.store(ctrl, 0, 1);
    Atomics.notify(ctrl, 0);
  }

  // an engine stopped (its document was removed): the reads it's waiting for that haven't
  // started are dropped, and nothing more is answered on its channel
  function forget(channel) {
    channel.dead = true;
    for (const q of [tessQueue, paddleQueue, eitherQueue, barcodeQueue]) {
      for (let i = q.length - 1; i >= 0; i--) if (q[i].owner === channel) q.splice(i, 1);
    }
    for (const [id, t] of tickets) if (t.owner === channel) tickets.delete(id);
  }

  // the counts so far, rounded; `reset`: start again from nothing
  function stats(reset = false) {
    const out = Object.fromEntries(Object.entries(counts).map(([k, c]) => [k, { n: c.n, seconds: +c.seconds.toFixed(1) }]));
    if (reset) counts = {};
    return out;
  }

  return { channel, answer, handlers, forget, stats };
})();
