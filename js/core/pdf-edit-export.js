/**
 * Write Edit PDF objects into a pdf-lib document.
 *
 * Objects use "visual" coordinates in PDF points: origin at the top-left of
 * the page as it is displayed (after its /Rotate), y pointing down — exactly
 * what the editor shows. They are mapped to raw page space here, so edits land
 * in the right place on rotated pages too.
 */
import { loadPdfLib } from './libs.js';
import { visualGeometry } from './pdf-tools.js';
import { AppError } from './errors.js';
import { hexToRgb01, yieldToUI, throwIfAborted } from './utils.js';

/** Text box model shared with the editor: line height and first-baseline offset (× font size). */
export const TEXT_LINE_HEIGHT = 1.2;
export const TEXT_FONTS = {
  helvetica: { label: 'Sans (Helvetica)', css: 'Helvetica, Arial, "Liberation Sans", sans-serif', baseline: 0.947, std: ['Helvetica', 'HelveticaBold'] },
  times: { label: 'Serif (Times)', css: '"Times New Roman", Times, "Liberation Serif", serif', baseline: 0.938, std: ['TimesRoman', 'TimesRomanBold'] },
  courier: { label: 'Mono (Courier)', css: '"Courier New", Courier, "Liberation Mono", monospace', baseline: 0.866, std: ['Courier', 'CourierBold'] },
};

const rgbOf = (rgb, hex) => { const c = hexToRgb01(hex); return rgb(c.r, c.g, c.b); };

/**
 * @param {any} doc pdf-lib document (modified in place)
 * @param {object[]} objects editor objects (in z-order)
 * @param {Map<string, {bytes: Uint8Array, mime: string}>} assets images by id
 */
export async function applyEdits(doc, objects, assets, { signal, onProgress } = {}) {
  const PDFLib = await loadPdfLib();
  const { rgb, degrees, StandardFonts, LineCapStyle, BlendMode } = PDFLib;
  const pages = doc.getPages();
  const fonts = new Map();
  const images = new Map();

  const getFont = async (family, bold) => {
    const name = (TEXT_FONTS[family] || TEXT_FONTS.helvetica).std[bold ? 1 : 0];
    if (!fonts.has(name)) {
      const font = await doc.embedFont(StandardFonts[name]);
      font.__charset = new Set(font.getCharacterSet?.() || []);
      fonts.set(name, font);
    }
    return fonts.get(name);
  };
  const getImage = async (id) => {
    if (!images.has(id)) {
      const a = assets.get(id);
      if (!a) throw new AppError('An inserted image is missing. Please insert it again.', 'input');
      images.set(id, a.mime === 'image/png' ? await doc.embedPng(a.bytes) : await doc.embedJpg(a.bytes));
    }
    return images.get(id);
  };

  for (let n = 0; n < objects.length; n++) {
    throwIfAborted(signal);
    const o = objects[n];
    const page = pages[o.page];
    if (!page) continue;
    const { H, rot, toPage } = visualGeometry(page);
    const rotate = degrees(rot);
    // Visual (top-left origin, y down) → raw page point.
    const pt = (x, y) => toPage(x, H - y);
    const boxOrigin = () => pt(o.x, o.y + o.h); // bottom-left corner of a box as displayed

    switch (o.type) {
      case 'whiteout': {
        const { x, y } = boxOrigin();
        page.drawRectangle({ x, y, width: o.w, height: o.h, color: rgbOf(rgb, o.fill || '#ffffff'), rotate });
        break;
      }
      case 'highlight': {
        const { x, y } = boxOrigin();
        page.drawRectangle({ x, y, width: o.w, height: o.h, color: rgbOf(rgb, o.color), opacity: 0.38, blendMode: BlendMode?.Multiply, rotate });
        break;
      }
      case 'rect': {
        const { x, y } = boxOrigin();
        page.drawRectangle({ x, y, width: o.w, height: o.h, borderColor: rgbOf(rgb, o.color), borderWidth: o.strokeWidth, rotate });
        break;
      }
      case 'line':
      case 'arrow': {
        const color = rgbOf(rgb, o.color);
        const line = (x1, y1, x2, y2) => page.drawLine({ start: pt(x1, y1), end: pt(x2, y2), thickness: o.strokeWidth, color, lineCap: LineCapStyle?.Round });
        line(o.x1, o.y1, o.x2, o.y2);
        if (o.type === 'arrow') {
          const a = Math.atan2(o.y2 - o.y1, o.x2 - o.x1);
          const len = Math.max(7, o.strokeWidth * 4.5);
          for (const s of [-1, 1]) line(o.x2, o.y2, o.x2 - len * Math.cos(a + s * 0.45), o.y2 - len * Math.sin(a + s * 0.45));
        }
        break;
      }
      case 'image': {
        const img = await getImage(o.asset);
        const { x, y } = boxOrigin();
        page.drawImage(img, { x, y, width: o.w, height: o.h, rotate });
        break;
      }
      case 'text': {
        const text = String(o.text || '').replace(/\r/g, '');
        if (!text.trim()) break;
        const font = await getFont(o.font, o.bold);
        const bad = [...new Set([...text.replace(/\n/g, '')].filter((ch) => font.__charset.size && !font.__charset.has(ch.codePointAt(0))))];
        if (bad.length) {
          throw new AppError(`Page ${o.page + 1}: the built-in PDF fonts can't print ${bad.slice(0, 6).map((c) => `"${c}"`).join(', ')}. Please use Latin letters, numbers and common punctuation (for example "Rs." instead of "₹").`, 'font');
        }
        const spec = TEXT_FONTS[o.font] || TEXT_FONTS.helvetica;
        const color = rgbOf(rgb, o.color);
        text.split('\n').forEach((lineText, i) => {
          if (!lineText) return;
          const { x, y } = pt(o.x, o.y + o.size * (spec.baseline + i * TEXT_LINE_HEIGHT));
          page.drawText(lineText, { x, y, size: o.size, font, color, rotate });
        });
        break;
      }
      default:
        break;
    }
    if (n % 25 === 24) { onProgress?.(n / objects.length); await yieldToUI(); }
  }
  try {
    doc.setProducer('Bannu\'s PDF Tool');
    doc.setModificationDate(new Date());
  } catch { /* optional */ }
  return doc;
}
