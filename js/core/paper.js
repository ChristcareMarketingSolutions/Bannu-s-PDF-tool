/**
 * Paper-size names for PDF pages (A0–A5, Letter, Legal, Tabloid…), used to
 * label thumbnails so mixed A4 / A3 documents are easy to work with.
 */
const MM = 72 / 25.4;
const SIZES = [
  ['A0', 841, 1189], ['A1', 594, 841], ['A2', 420, 594], ['A3', 297, 420], ['A4', 210, 297], ['A5', 148, 210],
  ['B4', 250, 353], ['B5', 176, 250],
  ['Letter', 215.9, 279.4], ['Legal', 215.9, 355.6], ['Tabloid', 279.4, 431.8],
];

/**
 * @param {number} w displayed width in points
 * @param {number} h displayed height in points
 * @returns {{name: string, short: string, long: string, landscape: boolean}}
 */
export function paperSize(w, h) {
  const landscape = w > h * 1.01;
  const a = Math.min(w, h) / MM;
  const b = Math.max(w, h) / MM;
  const mm = `${Math.round(w / MM)} × ${Math.round(h / MM)} mm`;
  const match = SIZES.find(([, sw, sh]) => Math.abs(a - sw) <= Math.max(4, sw * 0.02) && Math.abs(b - sh) <= Math.max(4, sh * 0.02));
  const name = match ? match[0] : 'Custom';
  return {
    name,
    landscape,
    short: match ? `${name}${landscape ? ' L' : ''}` : `${Math.round(w / MM)}×${Math.round(h / MM)}`,
    long: match ? `${name} ${landscape ? 'landscape' : 'portrait'} (${mm})` : `Custom size (${mm})`,
  };
}

/** Displayed paper size of a PDF.js page (takes /Rotate into account). */
export function pdfjsPageSize(page) {
  const [x0, y0, x1, y1] = page.view;
  const w = Math.abs(x1 - x0);
  const h = Math.abs(y1 - y0);
  return (page.rotate || 0) % 180 ? paperSize(h, w) : paperSize(w, h);
}

/**
 * Read the paper size of every page of a PDF.js document.
 * @returns {Promise<ReturnType<typeof paperSize>[]>}
 */
export async function readPageSizes(pdfjsDoc, { isCancelled } = {}) {
  const out = [];
  for (let i = 1; i <= pdfjsDoc.numPages; i++) {
    if (isCancelled?.()) break;
    out.push(pdfjsPageSize(await pdfjsDoc.getPage(i)));
  }
  return out;
}

/** "17 × A4, 3 × A3" */
export function sizeMix(sizes) {
  const counts = new Map();
  sizes.forEach((s) => counts.set(s.name, (counts.get(s.name) || 0) + 1));
  return [...counts].sort((a, b) => b[1] - a[1]).map(([n, c]) => `${c} × ${n}`).join(', ');
}
