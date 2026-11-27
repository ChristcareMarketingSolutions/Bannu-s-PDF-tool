/**
 * Compression engine — isolated so it can be swapped for a stronger engine
 * later (e.g. a WebAssembly build of qpdf or Ghostscript) without touching the UI.
 *
 * Strategies (all run 100% in the browser):
 *
 *  1. "low" — Lossless clean-up
 *       • removes unreachable objects (old revisions, orphaned resources)
 *       • re-saves with compressed object streams
 *     Text, vectors, forms and bookmarks are untouched.
 *
 *  2. "recommended" — Optimise images
 *       • everything from (1), plus
 *       • re-encodes embedded JPEG photos at a lower quality and caps their
 *         resolution, keeping text and vector graphics sharp and selectable.
 *
 *  3. "strong" — Maximum compression
 *       • renders every page to a JPEG image and rebuilds the PDF.
 *       • smallest files, but text is no longer selectable/searchable.
 *
 *  4. "target" — Compress to a size the user chooses (e.g. 55 MB → 50 MB)
 *       • tries, in order, the gentlest step that reaches the target:
 *         lossless clean-up → photo re-compression (light → heavy, text
 *         stays selectable) → optionally pages-to-images (high → low DPI);
 *       • each ladder is searched with size estimates (re-encoded image
 *         sizes / sampled pages), then the chosen step is built and checked.
 *
 * If a strategy does not make the file smaller, the original is returned.
 *
 * To add a strategy: implement `async (ctx) => Uint8Array` and register it
 * in STRATEGIES below.
 */
import { loadPdfLib } from './libs.js';
import { loadPdfLibDoc, openWithPdfjs, readBytes } from './pdf-loader.js';
import { renderPageToCanvas } from './render.js';
import { readJpegOrientation, reencodeImage } from './image-utils.js';
import { collectGarbage } from './pdf-tools.js';
import { canvasToBlob, releaseCanvas, throwIfAborted, yieldToUI } from './utils.js';

export const COMPRESSION_LEVELS = {
  low: {
    label: 'Light',
    title: 'Lossless clean-up',
    description: 'Removes unused data and restructures the file. No quality loss at all.',
    strategy: 'cleanup',
  },
  recommended: {
    label: 'Recommended',
    title: 'Optimise images',
    description: 'Recompresses photos inside the PDF. Text stays sharp and selectable.',
    strategy: 'images',
    maxDimension: 1700,
    quality: 0.62,
  },
  strong: {
    label: 'Strong',
    title: 'Maximum compression',
    description: 'Converts each page to an image. Smallest size, but text is no longer selectable.',
    strategy: 'rasterize',
    dpi: 110,
    quality: 0.6,
  },
  target: {
    label: 'Target size',
    title: 'Compress to the size you need',
    description: 'Enter a maximum size (e.g. 50 MB). Uses the gentlest compression that gets under it.',
    strategy: 'target',
  },
};

/** Photo re-compression steps, gentlest first. */
const IMAGE_STEPS = [
  [0.94, 5000], [0.92, 4200], [0.9, 3600], [0.88, 3200], [0.85, 3000], [0.82, 2800], [0.78, 2600],
  [0.74, 2400], [0.7, 2200], [0.66, 2000], [0.62, 1800], [0.57, 1650], [0.52, 1500], [0.47, 1350],
  [0.42, 1200], [0.38, 1100], [0.34, 1000], [0.28, 800],
].map(([quality, maxDimension]) => ({ quality, maxDimension }));
/** Page-to-image steps, gentlest first. */
const RASTER_STEPS = [
  [300, 0.85], [250, 0.8], [200, 0.75], [170, 0.72], [150, 0.7], [130, 0.65], [110, 0.6],
  [96, 0.52], [85, 0.46], [72, 0.42], [60, 0.36], [50, 0.3],
].map(([dpi, quality]) => ({ dpi, quality }));

const STRATEGIES = {
  cleanup: cleanupStrategy,
  images: imagesStrategy,
  rasterize: rasterizeStrategy,
  target: targetStrategy,
};

/**
 * @returns {Promise<{blob: Blob, originalSize: number, reduced: boolean, details: string}>}
 */
export async function compressPdf({ file, password, level = 'recommended', targetBytes, allowRasterize = true, progress, signal }) {
  const settings = COMPRESSION_LEVELS[level] || COMPRESSION_LEVELS.recommended;
  const run = STRATEGIES[settings.strategy];
  const ctx = { file, password, settings, progress, signal, details: [], targetBytes, allowRasterize, result: {} };
  const bytes = await run(ctx);
  const reduced = bytes.byteLength < file.size;
  const blob = reduced
    ? new Blob([bytes], { type: 'application/pdf' })
    : new Blob([await readBytes(file)], { type: 'application/pdf' });
  const targetMet = targetBytes ? blob.size <= targetBytes : undefined;
  return { blob, originalSize: file.size, reduced, targetMet, method: ctx.result.method, details: ctx.details.join(' ') };
}

/* ------------------------------------------------------------------ */

async function cleanupStrategy(ctx) {
  ctx.progress?.indeterminate('Cleaning up the PDF structure…');
  const PDFLib = await loadPdfLib();
  const doc = await loadPdfLibDoc(ctx.file, ctx.password, ctx.file.name);
  throwIfAborted(ctx.signal);
  const removed = collectGarbage(doc, PDFLib);
  if (removed) ctx.details.push(`Removed ${removed} unused objects.`);
  ctx.progress?.indeterminate('Saving…');
  await yieldToUI();
  return doc.save({ useObjectStreams: true, updateFieldAppearances: false });
}

/** Find JPEG (DCTDecode) images that can safely be re-encoded. */
function findJpegImages(doc, PDFLib) {
  const { PDFName, PDFRawStream, PDFArray, PDFDict } = PDFLib;
  const context = doc.context;
  const candidates = [];
  for (const [ref, obj] of context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const dict = obj.dict;
    if (dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) continue;
    if (!isSingleFilter(dict.get(PDFName.of('Filter')), 'DCTDecode', PDFName, PDFArray)) continue;
    if (dict.get(PDFName.of('ImageMask'))) continue;
    if (dict.get(PDFName.of('Decode'))) continue;
    const bpc = dict.get(PDFName.of('BitsPerComponent'));
    if (bpc && bpc.asNumber?.() !== 8) continue;
    if (!isSupportedColorSpace(context.lookup(dict.get(PDFName.of('ColorSpace'))), context, PDFName, PDFArray, PDFDict)) continue;
    if (obj.contents.byteLength < 20 * 1024) continue; // tiny images: not worth it
    if (readJpegOrientation(obj.contents) !== 1) continue; // EXIF-rotated JPEGs would be mis-drawn
    candidates.push({ ref, obj, bytes: obj.contents });
  }
  return candidates;
}

/** Re-encode candidate images; returns [{ref, obj, bytes, width, height}] for those that got meaningfully smaller. */
async function reencodeJpegs(candidates, step, ctx, label) {
  const out = [];
  for (let i = 0; i < candidates.length; i++) {
    throwIfAborted(ctx.signal);
    ctx.progress?.set(i / Math.max(1, candidates.length), `${label} (${i + 1} of ${candidates.length})…`);
    const c = candidates[i];
    try {
      const { blob, width, height } = await reencodeImage(new Blob([c.bytes], { type: 'image/jpeg' }), { type: 'image/jpeg', quality: step.quality, maxDimension: step.maxDimension });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.byteLength < c.bytes.byteLength * 0.95) out.push({ ...c, newBytes: bytes, width, height });
    } catch {
      // Leave this image untouched if the browser cannot decode it.
    }
    if (i % 4 === 0) await yieldToUI();
  }
  return out;
}

function applyReencoded(doc, replaced, PDFLib) {
  const { PDFName, PDFNumber, PDFRawStream } = PDFLib;
  for (const r of replaced) {
    const dict = r.obj.dict;
    dict.set(PDFName.of('Width'), PDFNumber.of(r.width));
    dict.set(PDFName.of('Height'), PDFNumber.of(r.height));
    dict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8));
    dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceRGB'));
    dict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'));
    dict.delete(PDFName.of('DecodeParms'));
    dict.set(PDFName.of('Length'), PDFNumber.of(r.newBytes.byteLength));
    doc.context.assign(r.ref, PDFRawStream.of(dict, r.newBytes));
  }
}

async function imagesStrategy(ctx) {
  const PDFLib = await loadPdfLib();
  ctx.progress?.indeterminate('Analysing images…');
  const doc = await loadPdfLibDoc(ctx.file, ctx.password, ctx.file.name);
  collectGarbage(doc, PDFLib);
  const candidates = findJpegImages(doc, PDFLib);
  const replaced = await reencodeJpegs(candidates, ctx.settings, ctx, 'Optimising images');
  applyReencoded(doc, replaced, PDFLib);
  ctx.details.push(candidates.length
    ? `Optimised ${replaced.length} of ${candidates.length} images.`
    : 'No compressible photos were found, so only a lossless clean-up was applied.');
  ctx.progress?.indeterminate('Saving…');
  await yieldToUI();
  return doc.save({ useObjectStreams: true, updateFieldAppearances: false });
}

/** Render pages to JPEG and build a new PDF. `pages` = 1-based page numbers (default all). */
async function rasterize(ctx, pdfjsDoc, numPages, step, { pages, label = 'Compressing page' } = {}) {
  const { PDFDocument } = await loadPdfLib();
  const out = await PDFDocument.create();
  const list = pages || Array.from({ length: numPages }, (_, i) => i + 1);
  for (let k = 0; k < list.length; k++) {
    const n = list[k];
    throwIfAborted(ctx.signal);
    ctx.progress?.set(k / list.length, `${label} ${n} of ${numPages}…`);
    const { canvas, width, height } = await renderPageToCanvas(pdfjsDoc, n, { scale: step.dpi / 72 });
    try {
      const blob = await canvasToBlob(canvas, 'image/jpeg', step.quality);
      const jpg = await out.embedJpg(new Uint8Array(await blob.arrayBuffer()));
      const page = out.addPage([width, height]);
      page.drawImage(jpg, { x: 0, y: 0, width, height });
    } finally {
      releaseCanvas(canvas);
    }
    await yieldToUI();
  }
  return out.save({ useObjectStreams: true });
}

async function rasterizeStrategy(ctx) {
  const { doc: pdfjsDoc, numPages } = await openWithPdfjs(ctx.file, { password: ctx.password, signal: ctx.signal });
  try {
    // Start at the level's setting; if the result is not smaller (e.g. compact vector drawings
    // or already well-compressed scans), step down instead of returning the same file.
    let start = RASTER_STEPS.findIndex((s) => s.dpi <= ctx.settings.dpi);
    if (start < 0) start = 0;
    let best = null;
    for (let i = start; i < RASTER_STEPS.length; i++) {
      const step = RASTER_STEPS[i];
      const bytes = await rasterize(ctx, pdfjsDoc, numPages, step);
      if (!best || bytes.byteLength < best.bytes.byteLength) best = { bytes, step };
      if (bytes.byteLength < ctx.file.size * 0.97) break;
      ctx.progress?.indeterminate(`Not smaller yet — trying ${RASTER_STEPS[i + 1]?.dpi ?? step.dpi} DPI…`);
    }
    if (best.bytes.byteLength < ctx.file.size) ctx.details.push(`Converted ${numPages} pages to images at ${best.step.dpi} DPI.`);
    return best.bytes;
  } finally {
    pdfjsDoc.destroy();
  }
}

/* ------------------------------------------------------------------ */
/* Target size                                                         */
/* ------------------------------------------------------------------ */


/** Smallest index in [0, n) whose estimate fits, assuming estimates shrink as the index grows. */
async function firstFitting(n, estimate, fits) {
  let lo = 0;
  let hi = n - 1;
  let found = -1;
  const cache = new Map();
  const est = async (i) => { if (!cache.has(i)) cache.set(i, await estimate(i)); return cache.get(i); };
  if (!fits(await est(hi))) return { index: -1, cache };
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fits(await est(mid))) { found = mid; hi = mid - 1; } else lo = mid + 1;
  }
  return { index: found, cache };
}

async function targetStrategy(ctx) {
  const target = ctx.targetBytes;
  const PDFLib = await loadPdfLib();
  let best = null; // smallest result so far
  const consider = (bytes, method, detail) => {
    if (!best || bytes.byteLength < best.bytes.byteLength) best = { bytes, method, detail };
    return bytes.byteLength <= target;
  };
  const finish = (r, extra) => {
    ctx.result.method = r.method;
    ctx.details.push(r.bytes.byteLength <= target ? r.detail : `Smallest result: ${r.detail.charAt(0).toLowerCase()}${r.detail.slice(1)}`);
    if (extra) ctx.details.push(extra);
    return r.bytes;
  };

  // 1. Lossless clean-up.
  ctx.progress?.indeterminate('Step 1 of 3 — lossless clean-up…');
  const doc = await loadPdfLibDoc(ctx.file, ctx.password, ctx.file.name);
  collectGarbage(doc, PDFLib);
  const cleaned = await doc.save({ useObjectStreams: true, updateFieldAppearances: false });
  if (consider(cleaned, 'lossless', 'Lossless clean-up only — no quality change at all.')) return finish(best);

  // 2. Photo re-compression ladder (text and drawings stay vector and selectable).
  const candidates = findJpegImages(doc, PDFLib);
  const photoBytes = candidates.reduce((s, c) => s + c.bytes.byteLength, 0);
  if (candidates.length && cleaned.byteLength - photoBytes < target) {
    const results = new Map();
    const estimate = async (i) => {
      const replaced = await reencodeJpegs(candidates, IMAGE_STEPS[i], ctx, `Step 2 of 3 — testing photo quality ${Math.round(IMAGE_STEPS[i].quality * 100)}%`);
      results.set(i, replaced);
      const saved = replaced.reduce((s, r) => s + r.bytes.byteLength - r.newBytes.byteLength, 0);
      return cleaned.byteLength - saved;
    };
    const { index } = await firstFitting(IMAGE_STEPS.length, estimate, (size) => size <= target * 0.99);
    for (let i = index < 0 ? IMAGE_STEPS.length - 1 : index; i < IMAGE_STEPS.length; i++) {
      let replaced = results.get(i) || await reencodeJpegs(candidates, IMAGE_STEPS[i], ctx, 'Step 2 of 3 — compressing photos');
      // Touch as few photos as possible: biggest savings first, stop just under the target.
      const need = cleaned.byteLength - target * 0.985;
      const sorted = [...replaced].sort((x, y) => (y.bytes.byteLength - y.newBytes.byteLength) - (x.bytes.byteLength - x.newBytes.byteLength));
      let acc = 0;
      const chosen = [];
      for (const r of sorted) { if (acc >= need) break; chosen.push(r); acc += r.bytes.byteLength - r.newBytes.byteLength; }
      if (acc >= need) replaced = chosen;
      ctx.progress?.indeterminate('Step 2 of 3 — building the PDF…');
      const fresh = await loadPdfLibDoc(ctx.file, ctx.password, ctx.file.name);
      collectGarbage(fresh, PDFLib);
      applyReencoded(fresh, replaced.map((r) => ({ ...r, ref: r.ref, obj: fresh.context.lookup(r.ref) })), PDFLib);
      const bytes = await fresh.save({ useObjectStreams: true, updateFieldAppearances: false });
      const q = IMAGE_STEPS[i];
      const share = replaced.length < candidates.length ? `${replaced.length} of ${candidates.length} photos` : `All ${candidates.length} photos`;
      if (consider(bytes, 'images', `${share} re-compressed at ${Math.round(q.quality * 100)}% quality (max ${q.maxDimension} px); the rest of the file is unchanged. Text and drawings are still selectable.`)) return finish(best);
      if (index < 0) break;
    }
  }

  // 3. Pages to images (only if allowed).
  if (!ctx.allowRasterize) {
    return finish(best, 'Converting pages to images was not allowed, so this is the smallest size possible while keeping text selectable.');
  }
  const { doc: pdfjsDoc, numPages } = await openWithPdfjs(ctx.file, { password: ctx.password, signal: ctx.signal });
  try {
    // Estimate each step from a few sample pages, then build the gentlest step that fits.
    const sample = numPages <= 4 ? Array.from({ length: numPages }, (_, i) => i + 1)
      : [...new Set([1, Math.round(numPages * 0.25), Math.round(numPages * 0.5), Math.round(numPages * 0.75), numPages])];
    const estimate = async (i) => {
      const bytes = await rasterize(ctx, pdfjsDoc, numPages, RASTER_STEPS[i], { pages: sample, label: `Step 3 of 3 — testing ${RASTER_STEPS[i].dpi} DPI on page` });
      return (bytes.byteLength / sample.length) * numPages;
    };
    const { index } = await firstFitting(RASTER_STEPS.length, estimate, (size) => size <= target * 0.94);
    for (let i = Math.max(0, index < 0 ? RASTER_STEPS.length - 1 : index); i < RASTER_STEPS.length; i++) {
      const step = RASTER_STEPS[i];
      const bytes = await rasterize(ctx, pdfjsDoc, numPages, step, { label: `Step 3 of 3 — converting page (${step.dpi} DPI)` });
      if (consider(bytes, 'rasterize', `Pages converted to images at ${step.dpi} DPI (JPEG ${Math.round(step.quality * 100)}%). Text is no longer selectable or searchable.`)) return finish(best);
    }
  } finally {
    pdfjsDoc.destroy();
  }
  return finish(best, best.method !== 'rasterize' ? 'Converting pages to images made the file bigger, which happens with vector drawings and text-only PDFs.' : '');
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function isSingleFilter(filter, name, PDFName, PDFArray) {
  if (!filter) return false;
  if (filter === PDFName.of(name)) return true;
  return filter instanceof PDFArray && filter.size() === 1 && filter.get(0) === PDFName.of(name);
}

function isSupportedColorSpace(cs, context, PDFName, PDFArray, PDFDict) {
  if (cs === PDFName.of('DeviceRGB') || cs === PDFName.of('DeviceGray')) return true;
  // [/ICCBased <stream>] with 1 or 3 components
  if (cs instanceof PDFArray && cs.size() === 2 && cs.get(0) === PDFName.of('ICCBased')) {
    const stream = context.lookup(cs.get(1));
    const dict = stream?.dict instanceof PDFDict ? stream.dict : null;
    const n = dict?.get(PDFName.of('N'))?.asNumber?.();
    return n === 1 || n === 3;
  }
  return false;
}
