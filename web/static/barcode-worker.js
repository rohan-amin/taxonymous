// A page's barcodes, read off the page's thread: ZXing (zxing-wasm, the same ZXing C++ the
// app uses natively) on the page's grey pixels. Only what scans is reported, by its outline.
"use strict";
importScripts("barcode/zxing-reader.js");
ZXingWASM.prepareZXingModule({ overrides: { locateFile: (f) => `barcode/${f}` } });

onmessage = async (e) => {
  const { grey, width, height, formats } = e.data;
  try {
    const rgba = new Uint8ClampedArray(4 * width * height);
    const pixels = new Uint32Array(rgba.buffer);
    for (let i = 0; i < grey.length; i++) pixels[i] = 0xff000000 | (grey[i] * 0x010101);
    const found = await ZXingWASM.readBarcodes(new ImageData(rgba, width, height),
                                               { formats, tryHarder: true, maxNumberOfSymbols: 32 });
    postMessage({ found: found.filter((r) => r.isValid).map((r) => r.position) });
  } catch (err) {
    postMessage({ error: String(err) });
  }
};
