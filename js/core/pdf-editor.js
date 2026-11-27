/**
 * PdfEditor — page editor used by the Edit PDF tool.
 *
 * Shows one page at a time (PDF.js render) with an overlay where the user adds
 * text, white-out boxes, highlights, rectangles, lines, arrows, images,
 * signatures and date stamps, or replaces existing text (white-out + editable
 * copy in a matching size). Nothing touches the PDF until export
 * (js/core/pdf-edit-export.js).
 *
 * Objects are stored in "visual" PDF points: origin top-left of the page as
 * displayed, y down. On screen everything is multiplied by `zoom`.
 */
import { h, clear, announce } from './dom.js';
import { icon } from './icons.js';
import { button, select } from './ui.js';
import { loadPdfjs } from './libs.js';
import { renderPageToCanvas } from './render.js';
import { reencodeImage } from './image-utils.js';
import { releaseCanvas, clamp, canvasToBlob, isImageFile } from './utils.js';
import { friendlyMessage, logError } from './errors.js';
import { TEXT_FONTS, TEXT_LINE_HEIGHT } from './pdf-edit-export.js';

const TOOLS = [
  { id: 'select', label: 'Select', icon: 'cursor', hint: 'Click an item to select it. Drag to move, drag the corner handles to resize. Double-click text to edit. Delete key removes it.' },
  { id: 'replace', label: 'Replace text', icon: 'replaceText', hint: 'Click a line of the PDF’s own text: it is covered in white and an editable copy appears on top in a matching size.' },
  { id: 'text', label: 'Text', icon: 'type', hint: 'Click where the text should start, then type.' },
  { id: 'whiteout', label: 'White-out', icon: 'whiteout', hint: 'Drag a box over anything you want to hide. It is covered with white in the saved PDF.' },
  { id: 'highlight', label: 'Highlight', icon: 'highlighter', hint: 'Drag over text to highlight it.' },
  { id: 'rect', label: 'Box', icon: 'square', hint: 'Drag to draw a rectangle outline.' },
  { id: 'line', label: 'Line', icon: 'line', hint: 'Drag to draw a line. Hold Shift for straight horizontal/vertical lines.' },
  { id: 'arrow', label: 'Arrow', icon: 'arrow', hint: 'Drag from the tail to the point of the arrow. Hold Shift to keep it straight.' },
  { id: 'image', label: 'Image', icon: 'image', hint: 'Choose a JPG or PNG; it is placed in the middle of the page.' },
  { id: 'signature', label: 'Signature', icon: 'signature', hint: 'Draw or upload your signature; it is placed on the page for you to move and resize.' },
  { id: 'date', label: 'Date', icon: 'calendar', hint: 'Click to place today’s date.' },
];
const BOX_TYPES = new Set(['whiteout', 'highlight', 'rect', 'image']);
const LINE_TYPES = new Set(['line', 'arrow']);
const DATE_FORMATS = [
  { value: 'dmy', label: 'DD/MM/YYYY' },
  { value: 'dMy', label: 'DD-Mon-YYYY' },
  { value: 'long', label: 'D Month YYYY' },
  { value: 'iso', label: 'YYYY-MM-DD' },
];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const pad2 = (n) => String(n).padStart(2, '0');
function formatDate(d, fmt) {
  switch (fmt) {
    case 'dMy': return `${pad2(d.getDate())}-${MONTHS[d.getMonth()].slice(0, 3)}-${d.getFullYear()}`;
    case 'long': return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
    case 'iso': return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    default: return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
  }
}

let idCounter = 0;
const newId = () => `o${Date.now().toString(36)}${(idCounter++).toString(36)}`;

export class PdfEditor {
  /**
   * @param {{doc:any, numPages:number, onChange?:() => void}} o
   */
  constructor({ doc, numPages, onChange }) {
    this.doc = doc;
    this.numPages = numPages;
    this.onChange = onChange;
    this.objects = [];
    this.assets = new Map(); // id -> {bytes, mime, url, width, height}
    this.history = [];
    this.future = [];
    this.pageIndex = 0;
    this.tool = 'select';
    this.selectedId = null;
    this.editingId = null;
    this.userZoom = 1;
    this.zoom = 1;
    this.pageSize = { W: 612, H: 792 };
    this.renderToken = 0;
    this.destroyed = false;
    this.defaults = { color: '#1d1b26', size: 11, font: 'helvetica', bold: false, strokeWidth: 1.5, highlight: '#ffe14d', dateFormat: 'dmy' };
    this.textItems = null;
    this.build();
    this.ro = new ResizeObserver(() => { if (!this.destroyed) this.layout(); });
    this.ro.observe(this.stage);
    this.goTo(0);
  }

  /* ------------------------------------------------------------------ */
  /* DOM                                                                */
  /* ------------------------------------------------------------------ */

  build() {
    this.toolButtons = new Map();
    const toolbar = h('div', { class: 'edit-tools', role: 'toolbar', 'aria-label': 'Editing tools' },
      TOOLS.map((t) => {
        const b = h('button', { type: 'button', class: 'edit-tool', title: t.label, 'aria-pressed': 'false', onClick: () => this.setTool(t.id) },
          icon(t.icon, { size: 18 }), h('span', { class: 'edit-tool-label' }, t.label));
        this.toolButtons.set(t.id, b);
        return b;
      }),
      h('span', { class: 'edit-tools-sep', 'aria-hidden': 'true' }),
      this.undoBtn = button('Undo', { variant: 'ghost', size: 'sm', iconOnly: true, iconName: 'undo', onClick: () => this.undo(), title: 'Undo (Ctrl+Z)' }),
      this.redoBtn = button('Redo', { variant: 'ghost', size: 'sm', iconOnly: true, iconName: 'redo', onClick: () => this.redo(), title: 'Redo (Ctrl+Y)' }));

    this.hint = h('p', { class: 'edit-hint', 'aria-live': 'polite' });
    this.props = h('div', { class: 'edit-props' });

    this.pageInput = h('input', { type: 'number', class: 'input edit-page-input', min: '1', max: String(this.numPages), value: '1', 'aria-label': 'Page number' });
    this.pageInput.addEventListener('change', () => this.goTo(clamp(Number(this.pageInput.value) - 1 || 0, 0, this.numPages - 1)));
    this.zoomLabel = h('span', { class: 'edit-zoom-label' }, '100%');
    const nav = h('div', { class: 'edit-nav' },
      button('Previous page', { variant: 'ghost', size: 'sm', iconOnly: true, iconName: 'chevronLeft', onClick: () => this.goTo(this.pageIndex - 1) }),
      h('label', { class: 'edit-page-label' }, 'Page ', this.pageInput, ` of ${this.numPages}`),
      button('Next page', { variant: 'ghost', size: 'sm', iconOnly: true, iconName: 'chevronRight', onClick: () => this.goTo(this.pageIndex + 1) }),
      h('span', { class: 'edit-tools-sep', 'aria-hidden': 'true' }),
      button('Zoom out', { variant: 'ghost', size: 'sm', iconOnly: true, iconName: 'zoomOut', onClick: () => this.setZoom(this.userZoom / 1.25) }),
      this.zoomLabel,
      button('Zoom in', { variant: 'ghost', size: 'sm', iconOnly: true, iconName: 'zoomIn', onClick: () => this.setZoom(this.userZoom * 1.25) }),
      button('Fit width', { variant: 'ghost', size: 'sm', onClick: () => this.setZoom(1) }));

    this.canvasHolder = h('div', { class: 'edit-canvas' });
    this.textLayer = h('div', { class: 'edit-textlayer' });
    this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.svg.setAttribute('class', 'edit-svg');
    this.layer = h('div', { class: 'edit-layer' });
    this.handles = h('div', { class: 'edit-handles' });
    this.pageEl = h('div', { class: 'edit-page' }, this.canvasHolder, this.textLayer, this.svg, this.layer, this.handles);
    this.stage = h('div', { class: 'edit-stage', tabindex: '0', 'aria-label': 'Page editor' }, this.pageEl);

    this.el = h('div', { class: 'editor' }, toolbar, this.props, this.hint, nav, this.stage);

    this.pageEl.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    this.pageEl.addEventListener('dblclick', (e) => this.onDoubleClick(e));
    this.keyHandler = (e) => this.onKey(e);
    this.el.addEventListener('keydown', this.keyHandler);
    // Esc used inside the editor (finish typing, deselect, leave a tool) must not close the tool window.
    this.cancelGuard = (e) => {
      if (performance.now() - (this.escHandledAt || 0) < 400) { e.preventDefault(); e.stopImmediatePropagation(); }
    };
    window.addEventListener('cancel', this.cancelGuard, true);
    this.setTool('select');
  }

  /* ------------------------------------------------------------------ */
  /* Pages & zoom                                                       */
  /* ------------------------------------------------------------------ */

  async goTo(index) {
    if (this.destroyed) return;
    this.commitEditing();
    this.pageIndex = clamp(index, 0, this.numPages - 1);
    this.pageInput.value = String(this.pageIndex + 1);
    this.selectedId = null;
    this.textItems = null;
    const page = await this.doc.getPage(this.pageIndex + 1);
    const vp = page.getViewport({ scale: 1 });
    page.cleanup();
    this.pageSize = { W: vp.width, H: vp.height };
    this.layout();
    if (this.tool === 'replace') this.loadTextItems();
  }

  setZoom(z) {
    this.userZoom = clamp(z, 0.4, 4);
    this.layout();
  }

  layout() {
    const avail = Math.max(200, this.stage.clientWidth - 24);
    const fit = avail / this.pageSize.W;
    this.zoom = fit * this.userZoom;
    this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
    const w = Math.round(this.pageSize.W * this.zoom);
    const hgt = Math.round(this.pageSize.H * this.zoom);
    Object.assign(this.pageEl.style, { width: `${w}px`, height: `${hgt}px` });
    this.svg.setAttribute('width', String(w));
    this.svg.setAttribute('height', String(hgt));
    this.renderObjects();
    if (this.textItems) this.renderTextItems();
    clearTimeout(this.renderTimer);
    this.renderTimer = setTimeout(() => this.renderPage(), 60);
  }

  async renderPage() {
    const token = ++this.renderToken;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    try {
      const { canvas } = await renderPageToCanvas(this.doc, this.pageIndex + 1, { scale: this.zoom * dpr });
      if (token !== this.renderToken || this.destroyed) { releaseCanvas(canvas); return; }
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      const old = this.canvasHolder.firstChild;
      this.canvasHolder.replaceChildren(canvas);
      if (old) releaseCanvas(old);
    } catch (err) {
      if (!this.destroyed) logError('edit-render', err);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Tools                                                              */
  /* ------------------------------------------------------------------ */

  setTool(id) {
    this.commitEditing();
    if (id === 'image') { this.pickImage(); id = 'select'; }
    if (id === 'signature') { this.openSignature(); id = 'select'; }
    this.tool = id;
    this.toolButtons.forEach((b, key) => b.setAttribute('aria-pressed', String(key === id)));
    this.pageEl.dataset.tool = id;
    this.hint.textContent = TOOLS.find((t) => t.id === id)?.hint || '';
    if (id === 'replace') this.loadTextItems(); else { this.textItems = null; clear(this.textLayer); }
    if (id !== 'select') this.select(null);
    this.renderProps();
  }

  async loadTextItems() {
    const index = this.pageIndex;
    try {
      const [pdfjs, page] = await Promise.all([loadPdfjs(), this.doc.getPage(index + 1)]);
      const vp = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      page.cleanup();
      if (index !== this.pageIndex || this.tool !== 'replace') return;
      const items = [];
      for (const it of content.items) {
        if (!it.str || !it.str.trim()) continue;
        const tx = pdfjs.Util.transform(vp.transform, it.transform);
        if (Math.abs(tx[1]) > 0.01 || Math.abs(tx[2]) > 0.01 || tx[0] <= 0) continue; // horizontal text only
        const size = Math.abs(tx[3]);
        const width = it.width; // user-space units = points at scale 1
        if (size < 2 || width < 1) continue;
        const family = content.styles?.[it.fontName]?.fontFamily || '';
        items.push({ str: it.str, x: tx[4], baseline: tx[5], size, width, family, fontName: it.fontName });
      }
      this.textItems = items;
      this.renderTextItems();
      if (!items.length) this.hint.textContent = 'No editable text was found on this page (it may be a scan). Use White-out and Text instead.';
    } catch (err) {
      logError('edit-text', err);
      this.hint.textContent = 'The text on this page could not be read. Use White-out and Text instead.';
    }
  }

  renderTextItems() {
    clear(this.textLayer);
    if (!this.textItems) return;
    const z = this.zoom;
    this.textItems.forEach((it, i) => {
      const box = h('button', {
        type: 'button', class: 'edit-textitem', title: `Replace "${it.str}"`, 'aria-label': `Replace text: ${it.str}`,
        style: { left: `${it.x * z}px`, top: `${(it.baseline - it.size * 0.95) * z}px`, width: `${it.width * z}px`, height: `${it.size * 1.2 * z}px` },
      });
      box.addEventListener('pointerdown', (e) => e.stopPropagation());
      box.addEventListener('click', () => this.replaceItem(i));
      this.textLayer.append(box);
    });
  }

  replaceItem(i) {
    const it = this.textItems?.[i];
    if (!it) return;
    const fam = /mono|courier/i.test(it.family) ? 'courier' : /serif/i.test(it.family) && !/sans/i.test(it.family) ? 'times' : 'helvetica';
    const bold = /bold|black|heavy/i.test(it.fontName || '');
    const spec = TEXT_FONTS[fam];
    this.pushHistory();
    const pad = Math.max(0.6, it.size * 0.08);
    this.objects.push({ id: newId(), page: this.pageIndex, type: 'whiteout', x: it.x - pad, y: it.baseline - it.size * 0.95 - pad, w: it.width + pad * 2, h: it.size * 1.2 + pad * 2, fill: '#ffffff' });
    const text = { id: newId(), page: this.pageIndex, type: 'text', x: it.x, y: it.baseline - it.size * spec.baseline, text: it.str, size: Math.round(it.size * 10) / 10, font: fam, bold, color: '#000000' };
    this.objects.push(text);
    this.textItems.splice(i, 1);
    this.renderTextItems();
    this.select(text.id);
    this.startEditing(text.id, true);
    this.changed();
  }

  /* ------------------------------------------------------------------ */
  /* Objects                                                            */
  /* ------------------------------------------------------------------ */

  pageObjects() { return this.objects.filter((o) => o.page === this.pageIndex); }
  get(id) { return this.objects.find((o) => o.id === id); }

  renderObjects() {
    const z = this.zoom;
    const keep = this.editingId;
    // Boxes & text (HTML)
    [...this.layer.children].forEach((el) => { if (el.dataset.id !== keep) el.remove(); });
    while (this.svg.firstChild) this.svg.removeChild(this.svg.firstChild);
    for (const o of this.pageObjects()) {
      if (LINE_TYPES.has(o.type)) { this.svg.append(this.lineEl(o, z)); continue; }
      if (o.id === keep) { this.positionText(this.layer.querySelector(`[data-id="${o.id}"]`), o); continue; }
      let el;
      if (o.type === 'text') {
        el = h('div', { class: 'edit-obj edit-text', dataset: { id: o.id } });
        el.textContent = o.text;
        this.positionText(el, o);
      } else {
        el = h('div', { class: `edit-obj edit-${o.type}`, dataset: { id: o.id }, style: { left: `${o.x * z}px`, top: `${o.y * z}px`, width: `${o.w * z}px`, height: `${o.h * z}px` } });
        if (o.type === 'highlight') el.style.background = o.color;
        if (o.type === 'rect') el.style.border = `${Math.max(1, o.strokeWidth * z)}px solid ${o.color}`;
        if (o.type === 'whiteout') el.style.background = o.fill || '#ffffff';
        if (o.type === 'image') {
          const a = this.assets.get(o.asset);
          if (a) el.append(h('img', { src: a.url, alt: '', draggable: 'false' }));
        }
      }
      this.layer.append(el);
    }
    // keep the element being edited on top in z-order position
    this.renderHandles();
  }

  positionText(el, o) {
    if (!el) return;
    const z = this.zoom;
    Object.assign(el.style, {
      left: `${o.x * z}px`, top: `${o.y * z}px`,
      fontSize: `${o.size * z}px`, lineHeight: String(TEXT_LINE_HEIGHT),
      fontFamily: (TEXT_FONTS[o.font] || TEXT_FONTS.helvetica).css,
      fontWeight: o.bold ? '700' : '400', color: o.color,
    });
  }

  lineEl(o, z) {
    const NS = 'http://www.w3.org/2000/svg';
    const g = document.createElementNS(NS, 'g');
    g.dataset.id = o.id;
    g.setAttribute('class', 'edit-obj');
    const mk = (x1, y1, x2, y2, cls, width) => {
      const l = document.createElementNS(NS, 'line');
      l.setAttribute('x1', String(x1 * z)); l.setAttribute('y1', String(y1 * z));
      l.setAttribute('x2', String(x2 * z)); l.setAttribute('y2', String(y2 * z));
      l.setAttribute('stroke', cls ? 'transparent' : o.color);
      l.setAttribute('stroke-width', String(width));
      l.setAttribute('stroke-linecap', 'round');
      if (cls) l.setAttribute('class', cls);
      g.append(l);
    };
    mk(o.x1, o.y1, o.x2, o.y2, 'edit-hit', 14);
    const sw = Math.max(1, o.strokeWidth * z);
    mk(o.x1, o.y1, o.x2, o.y2, null, sw);
    if (o.type === 'arrow') {
      const a = Math.atan2(o.y2 - o.y1, o.x2 - o.x1);
      const len = Math.max(7, o.strokeWidth * 4.5);
      for (const s of [-1, 1]) mk(o.x2, o.y2, o.x2 - len * Math.cos(a + s * 0.45), o.y2 - len * Math.sin(a + s * 0.45), null, sw);
    }
    return g;
  }

  /** Bounding box of an object in points (text measured from its element). */
  bounds(o) {
    if (LINE_TYPES.has(o.type)) return { x: Math.min(o.x1, o.x2), y: Math.min(o.y1, o.y2), w: Math.abs(o.x2 - o.x1), h: Math.abs(o.y2 - o.y1) };
    if (o.type === 'text') {
      const el = this.layer.querySelector(`[data-id="${o.id}"]`);
      const w = el ? el.offsetWidth / this.zoom : o.size * 4;
      const hh = el ? el.offsetHeight / this.zoom : o.size * TEXT_LINE_HEIGHT;
      return { x: o.x, y: o.y, w, h: hh };
    }
    return { x: o.x, y: o.y, w: o.w, h: o.h };
  }

  renderHandles() {
    clear(this.handles);
    const o = this.selectedId && this.get(this.selectedId);
    if (!o || o.page !== this.pageIndex) return;
    const z = this.zoom;
    const b = this.bounds(o);
    this.handles.append(h('div', { class: 'edit-selection', style: { left: `${b.x * z - 3}px`, top: `${b.y * z - 3}px`, width: `${b.w * z + 6}px`, height: `${b.h * z + 6}px` } }));
    const handle = (name, x, y) => this.handles.append(h('div', { class: 'edit-handle', dataset: { handle: name }, style: { left: `${x * z}px`, top: `${y * z}px` } }));
    if (LINE_TYPES.has(o.type)) {
      handle('p1', o.x1, o.y1);
      handle('p2', o.x2, o.y2);
    } else if (BOX_TYPES.has(o.type)) {
      handle('nw', b.x, b.y); handle('ne', b.x + b.w, b.y); handle('sw', b.x, b.y + b.h); handle('se', b.x + b.w, b.y + b.h);
    } else if (o.type === 'text') {
      handle('size', b.x + b.w, b.y + b.h);
    }
  }

  select(id) {
    if (this.editingId && this.editingId !== id) this.commitEditing();
    this.selectedId = id;
    this.renderHandles();
    this.renderProps();
  }

  /* ------------------------------------------------------------------ */
  /* Pointer interaction                                                */
  /* ------------------------------------------------------------------ */

  toPoints(e) {
    const r = this.pageEl.getBoundingClientRect();
    return { x: (e.clientX - r.left) / this.zoom, y: (e.clientY - r.top) / this.zoom };
  }

  onPointerDown(e) {
    if (e.button !== 0 || this.destroyed) return;
    const target = e.target;
    if (this.editingId && target.closest?.(`[data-id="${this.editingId}"]`)) return; // typing / caret placement
    const p = this.toPoints(e);
    const handleEl = target.closest?.('.edit-handle');
    const objEl = target.closest?.('[data-id]');

    if (handleEl && this.selectedId) {
      e.preventDefault();
      const sel = this.get(this.selectedId);
      this.beginDrag(e, { kind: 'handle', handle: handleEl.dataset.handle, start: p, orig: { ...sel }, origBounds: this.bounds(sel) });
      return;
    }
    if (this.tool === 'select' || (objEl && this.tool !== 'replace' && !['whiteout', 'highlight', 'rect', 'line', 'arrow'].includes(this.tool))) {
      this.commitEditing();
      if (objEl) {
        e.preventDefault();
        const id = objEl.dataset.id;
        if (this.tool !== 'select') this.setTool('select');
        this.select(id);
        this.beginDrag(e, { kind: 'move', start: p, orig: { ...this.get(id) } });
      } else {
        this.select(null);
      }
      return;
    }
    if (this.tool === 'text' || this.tool === 'date') {
      e.preventDefault();
      this.commitEditing();
      const d = this.defaults;
      const text = this.tool === 'date' ? formatDate(new Date(), d.dateFormat) : '';
      this.pushHistory();
      const o = { id: newId(), page: this.pageIndex, type: 'text', x: p.x, y: p.y - d.size * 0.6, text, size: d.size, font: d.font, bold: d.bold, color: d.color };
      this.objects.push(o);
      const wasDate = this.tool === 'date';
      this.setTool('select');
      this.renderObjects();
      this.select(o.id);
      if (!wasDate) this.startEditing(o.id); else this.changed();
      return;
    }
    if (['whiteout', 'highlight', 'rect', 'line', 'arrow'].includes(this.tool)) {
      e.preventDefault();
      this.commitEditing();
      const d = this.defaults;
      const base = { id: newId(), page: this.pageIndex, type: this.tool };
      const o = LINE_TYPES.has(this.tool)
        ? { ...base, x1: p.x, y1: p.y, x2: p.x, y2: p.y, color: d.color, strokeWidth: d.strokeWidth }
        : { ...base, x: p.x, y: p.y, w: 0, h: 0, color: this.tool === 'highlight' ? d.highlight : d.color, strokeWidth: d.strokeWidth, fill: '#ffffff' };
      this.pushHistory();
      this.objects.push(o);
      this.selectedId = o.id;
      this.beginDrag(e, { kind: 'create', start: p, orig: { ...o } });
    }
  }

  beginDrag(e, drag) {
    this.drag = { ...drag, moved: false };
    const pid = e.pointerId;
    try { this.pageEl.setPointerCapture(pid); } catch { /* ignore */ }
    const move = (ev) => this.onDragMove(ev);
    const up = (ev) => {
      this.pageEl.removeEventListener('pointermove', move);
      this.pageEl.removeEventListener('pointerup', up);
      this.pageEl.removeEventListener('pointercancel', up);
      try { this.pageEl.releasePointerCapture(pid); } catch { /* ignore */ }
      this.onDragEnd(ev);
    };
    this.pageEl.addEventListener('pointermove', move);
    this.pageEl.addEventListener('pointerup', up);
    this.pageEl.addEventListener('pointercancel', up);
  }

  onDragMove(e) {
    const d = this.drag;
    if (!d) return;
    const p = this.toPoints(e);
    let dx = p.x - d.start.x;
    let dy = p.y - d.start.y;
    if (!d.moved && Math.hypot(dx, dy) * this.zoom < 3) return;
    if (!d.moved && d.kind !== 'create') this.pushHistory();
    d.moved = true;
    const o = this.get(this.selectedId);
    if (!o) return;
    const { W, H } = this.pageSize;
    const shiftSnap = (x1, y1, x2, y2) => {
      if (!e.shiftKey) return [x2, y2];
      return Math.abs(x2 - x1) > Math.abs(y2 - y1) ? [x2, y1] : [x1, y2];
    };
    if (d.kind === 'move') {
      if (LINE_TYPES.has(o.type)) {
        Object.assign(o, { x1: d.orig.x1 + dx, y1: d.orig.y1 + dy, x2: d.orig.x2 + dx, y2: d.orig.y2 + dy });
      } else {
        const b = this.bounds(d.orig);
        o.x = clamp(d.orig.x + dx, -b.w + 4, W - 4);
        o.y = clamp(d.orig.y + dy, -b.h + 4, H - 4);
      }
    } else if (d.kind === 'create') {
      if (LINE_TYPES.has(o.type)) {
        [o.x2, o.y2] = shiftSnap(o.x1, o.y1, p.x, p.y);
      } else {
        o.x = Math.min(d.start.x, p.x); o.y = Math.min(d.start.y, p.y);
        o.w = Math.abs(dx); o.h = Math.abs(dy);
      }
    } else if (d.kind === 'handle') {
      const q = d.orig;
      if (d.handle === 'p1') [o.x1, o.y1] = shiftSnap(q.x2, q.y2, p.x, p.y);
      else if (d.handle === 'p2') [o.x2, o.y2] = shiftSnap(q.x1, q.y1, p.x, p.y);
      else if (d.handle === 'size') {
        const b = d.origBounds;
        const factor = clamp((b.w + dx) / Math.max(1, b.w), 0.2, 10);
        o.size = clamp(Math.round(q.size * factor * 10) / 10, 4, 200);
      } else {
        let x1 = q.x; let y1 = q.y; let x2 = q.x + q.w; let y2 = q.y + q.h;
        if (d.handle.includes('w')) x1 = q.x + dx; else x2 = q.x + q.w + dx;
        if (d.handle.includes('n')) y1 = q.y + dy; else y2 = q.y + q.h + dy;
        if (o.type === 'image' && !e.altKey) { // keep aspect ratio
          const ratio = q.h / q.w;
          const w = Math.max(6, Math.abs(x2 - x1));
          if (d.handle.includes('n')) y1 = y2 - w * ratio; else y2 = y1 + w * ratio;
        }
        o.x = Math.min(x1, x2); o.y = Math.min(y1, y2); o.w = Math.max(2, Math.abs(x2 - x1)); o.h = Math.max(2, Math.abs(y2 - y1));
      }
    }
    this.renderObjects();
  }

  onDragEnd() {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    const o = this.get(this.selectedId);
    if (d.kind === 'create' && o) {
      if (LINE_TYPES.has(o.type)) {
        if (Math.hypot(o.x2 - o.x1, o.y2 - o.y1) < 3) { o.x2 = o.x1 + 80; o.y2 = o.y1; }
      } else if (o.w < 3 || o.h < 3) {
        Object.assign(o, o.type === 'highlight' ? { w: 120, h: 14 } : o.type === 'whiteout' ? { w: 120, h: 18 } : { w: 120, h: 60 });
      }
      this.setTool('select');
      this.select(o.id);
      this.renderObjects();
      this.changed();
    } else if (d.moved) {
      this.renderObjects();
      this.renderProps();
      this.changed();
    }
  }

  onDoubleClick(e) {
    const objEl = e.target.closest?.('[data-id]');
    if (!objEl) return;
    const o = this.get(objEl.dataset.id);
    if (o?.type === 'text') this.startEditing(o.id);
  }

  /* ------------------------------------------------------------------ */
  /* Text editing                                                       */
  /* ------------------------------------------------------------------ */

  startEditing(id, selectAll = false) {
    const o = this.get(id);
    if (!o || o.type !== 'text') return;
    this.renderObjects();
    const el = this.layer.querySelector(`[data-id="${id}"]`);
    if (!el) return;
    this.editingId = id;
    this.editingBefore = o.text;
    el.contentEditable = 'true';
    el.spellcheck = true;
    el.classList.add('is-editing');
    el.setAttribute('role', 'textbox');
    el.setAttribute('aria-multiline', 'true');
    el.setAttribute('aria-label', 'Text');
    el.addEventListener('paste', (ev) => {
      ev.preventDefault();
      const t = (ev.clipboardData || window.clipboardData).getData('text/plain');
      document.execCommand('insertText', false, t);
    });
    el.addEventListener('input', () => { o.text = readText(el); this.renderHandles(); });
    el.addEventListener('blur', () => setTimeout(() => { if (this.editingId === id && document.activeElement !== el) this.commitEditing(); }, 0));
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    if (!selectAll) range.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  commitEditing() {
    const id = this.editingId;
    if (!id) return;
    this.editingId = null;
    const el = this.layer.querySelector(`[data-id="${id}"]`);
    const o = this.get(id);
    if (o && el) o.text = readText(el);
    if (el) { el.contentEditable = 'false'; el.classList.remove('is-editing'); el.removeAttribute('role'); }
    if (o && !o.text.trim()) {
      this.objects = this.objects.filter((x) => x.id !== id);
      if (this.selectedId === id) this.selectedId = null;
    } else if (o && o.text !== this.editingBefore && this.editingBefore !== undefined) {
      // record the pre-edit state for undo
      const snap = JSON.parse(JSON.stringify(this.objects));
      const prev = snap.find((x) => x.id === id);
      if (prev) prev.text = this.editingBefore;
      this.history.push(snap); this.future = [];
    }
    this.editingBefore = undefined;
    this.renderObjects();
    this.renderProps();
    this.changed();
  }

  /* ------------------------------------------------------------------ */
  /* Images & signatures                                                */
  /* ------------------------------------------------------------------ */

  pickImage() {
    const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif,image/bmp', hidden: true });
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      input.remove();
      if (file) await this.addImageFile(file);
    });
    this.el.append(input);
    input.click();
  }

  async addImageFile(file, { maxWidthPts = 220 } = {}) {
    try {
      if (!isImageFile(file)) throw new Error('not an image');
      const keepAlpha = file.type !== 'image/jpeg';
      const { blob, width, height } = await reencodeImage(file, { type: keepAlpha ? 'image/png' : 'image/jpeg', quality: 0.9, maxDimension: 2000 });
      this.addImageBlob(blob, width, height, maxWidthPts);
    } catch (err) {
      this.hint.textContent = err?.name === 'AppError' ? friendlyMessage(err) : 'That image could not be read. Please use a JPG or PNG file.';
    }
  }

  async addImageBlob(blob, pxW, pxH, maxWidthPts) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const id = newId();
    this.assets.set(id, { bytes, mime: blob.type, url: URL.createObjectURL(blob), width: pxW, height: pxH });
    const { W, H } = this.pageSize;
    const w = Math.min(maxWidthPts, W * 0.6);
    const hh = w * (pxH / pxW);
    this.pushHistory();
    const o = { id: newId(), page: this.pageIndex, type: 'image', asset: id, x: (W - w) / 2, y: Math.max(10, (H - hh) / 2), w, h: hh };
    this.objects.push(o);
    this.renderObjects();
    this.select(o.id);
    this.changed();
    announce('Image added. Drag it into place.');
  }

  openSignature() {
    const pad = h('canvas', { class: 'sig-pad', width: 1200, height: 400, 'aria-label': 'Signature drawing area' });
    const ctx = pad.getContext('2d');
    let color = '#10204a';
    let drawing = false;
    let last = null;
    let hasInk = false;
    const pos = (e) => { const r = pad.getBoundingClientRect(); return { x: (e.clientX - r.left) * (pad.width / r.width), y: (e.clientY - r.top) * (pad.height / r.height) }; };
    pad.addEventListener('pointerdown', (e) => { drawing = true; last = pos(e); pad.setPointerCapture(e.pointerId); e.preventDefault(); });
    pad.addEventListener('pointermove', (e) => {
      if (!drawing) return;
      const p = pos(e);
      ctx.strokeStyle = color; ctx.lineWidth = 5; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke();
      last = p; hasInk = true;
    });
    const stop = () => { drawing = false; };
    pad.addEventListener('pointerup', stop);
    pad.addEventListener('pointercancel', stop);

    const colorSel = select([{ value: '#10204a', label: 'Dark blue ink' }, { value: '#111111', label: 'Black ink' }], color);
    colorSel.addEventListener('change', () => { color = colorSel.value; });
    const upload = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', hidden: true });
    const dlg = h('dialog', { class: 'mini-dialog sig-dialog', 'aria-labelledby': 'sig-title' },
      h('h2', { id: 'sig-title' }, 'Add your signature'),
      h('p', { class: 'muted' }, 'Draw with your mouse, finger or stylus — or upload a scan of your signature.'),
      pad,
      h('div', { class: 'sig-row' },
        colorSel,
        button('Clear', { variant: 'ghost', size: 'sm', onClick: () => { ctx.clearRect(0, 0, pad.width, pad.height); hasInk = false; } }),
        button('Upload image…', { variant: 'ghost', size: 'sm', iconName: 'upload', onClick: () => upload.click() })),
      upload,
      h('div', { class: 'dialog-actions' },
        button('Cancel', { variant: 'secondary', onClick: () => finish() }),
        button('Add signature', { variant: 'primary', iconName: 'check', onClick: () => use() })));
    const finish = () => { dlg.close(); dlg.remove(); };
    const use = async () => {
      if (!hasInk) { finish(); return; }
      const crop = trimCanvas(pad);
      finish();
      if (!crop) return;
      try {
        const blob = await canvasToBlob(crop, 'image/png');
        await this.addImageBlob(blob, crop.width, crop.height, 150);
      } finally { releaseCanvas(crop); }
    };
    upload.addEventListener('change', async () => {
      const f = upload.files?.[0];
      finish();
      if (f) await this.addImageFile(f, { maxWidthPts: 150 });
    });
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(); });
    (document.querySelector('dialog[open].workspace') || document.body).append(dlg);
    dlg.showModal();
  }

  /* ------------------------------------------------------------------ */
  /* Properties bar                                                     */
  /* ------------------------------------------------------------------ */

  renderProps() {
    const o = this.selectedId && this.get(this.selectedId);
    const type = o ? o.type : this.tool;
    const target = o || this.defaults;
    const d = this.defaults;
    const controls = [];
    const update = (patch, remember = true) => {
      if (o) { this.pushHistory(); Object.assign(o, patch); this.renderObjects(); this.changed(); }
      if (remember) Object.assign(d, Object.fromEntries(Object.entries(patch).map(([k, v]) => [k === 'color' && type === 'highlight' ? 'highlight' : k, v])));
    };
    const colorInput = (value, label, key = 'color') => {
      const c = h('input', { type: 'color', class: 'color-input edit-color', value, 'aria-label': label, title: label });
      c.addEventListener('change', () => update({ [key]: c.value }));
      return c;
    };

    if (type === 'text' || type === 'date' || type === 'replace') {
      const font = select(Object.entries(TEXT_FONTS).map(([value, f]) => ({ value, label: f.label })), target.font || 'helvetica', { 'aria-label': 'Font' });
      font.addEventListener('change', () => update({ font: font.value }));
      const size = h('input', { type: 'number', class: 'input edit-size', min: '4', max: '200', step: '0.5', value: String(target.size ?? 11), 'aria-label': 'Font size', title: 'Font size (pt)' });
      size.addEventListener('change', () => { const v = clamp(Number(size.value) || 11, 4, 200); update({ size: v }); });
      const bold = h('button', { type: 'button', class: 'edit-tool edit-toggle', 'aria-pressed': String(!!target.bold), title: 'Bold', 'aria-label': 'Bold' }, icon('bold', { size: 16 }));
      bold.addEventListener('click', () => { const v = bold.getAttribute('aria-pressed') !== 'true'; bold.setAttribute('aria-pressed', String(v)); update({ bold: v }); });
      if (type !== 'replace') controls.push(font, size, bold, colorInput(target.color || '#1d1b26', 'Text colour'));
      if (type === 'date') {
        const fmt = select(DATE_FORMATS, d.dateFormat, { 'aria-label': 'Date format', title: 'Date format' });
        fmt.addEventListener('change', () => { d.dateFormat = fmt.value; });
        controls.push(fmt);
      }
    } else if (type === 'highlight') {
      controls.push(colorInput(o ? o.color : d.highlight, 'Highlight colour'));
    } else if (type === 'rect' || type === 'line' || type === 'arrow') {
      const sw = select([0.75, 1, 1.5, 2, 3, 4, 6].map((v) => ({ value: String(v), label: `${v} pt` })), String(target.strokeWidth ?? 1.5), { 'aria-label': 'Line thickness', title: 'Line thickness' });
      sw.addEventListener('change', () => update({ strokeWidth: Number(sw.value) }));
      controls.push(colorInput(target.color || '#1d1b26', 'Colour'), sw);
    } else if (type === 'whiteout') {
      controls.push(colorInput(o ? o.fill || '#ffffff' : '#ffffff', 'Cover colour (match the paper)', 'fill'));
    }
    if (o) {
      controls.push(
        button('Duplicate', { variant: 'ghost', size: 'sm', iconOnly: true, iconName: 'copy', title: 'Duplicate', onClick: () => this.duplicate() }),
        button('Delete', { variant: 'ghost', size: 'sm', iconOnly: true, iconName: 'trash', title: 'Delete (Del)', onClick: () => this.removeSelected() }),
      );
    }
    this.props.replaceChildren(...(controls.length ? [h('span', { class: 'edit-props-title' }, o ? `Selected: ${labelOf(o.type)}` : `${labelOf(type)} style`), ...controls] : []));
    this.props.hidden = !controls.length;
  }

  /* ------------------------------------------------------------------ */
  /* Commands                                                           */
  /* ------------------------------------------------------------------ */

  removeSelected() {
    if (!this.selectedId) return;
    this.pushHistory();
    this.objects = this.objects.filter((o) => o.id !== this.selectedId);
    this.editingId = null;
    this.select(null);
    this.renderObjects();
    this.changed();
    announce('Item deleted');
  }

  duplicate() {
    const o = this.get(this.selectedId);
    if (!o) return;
    this.pushHistory();
    const c = { ...o, id: newId() };
    if (LINE_TYPES.has(c.type)) { c.x1 += 10; c.y1 += 10; c.x2 += 10; c.y2 += 10; } else { c.x += 10; c.y += 10; }
    this.objects.push(c);
    this.renderObjects();
    this.select(c.id);
    this.changed();
  }

  pushHistory() {
    this.history.push(JSON.parse(JSON.stringify(this.objects)));
    if (this.history.length > 200) this.history.shift();
    this.future = [];
    this.updateUndo();
  }

  undo() {
    this.commitEditing();
    if (!this.history.length) return;
    this.future.push(JSON.parse(JSON.stringify(this.objects)));
    this.objects = this.history.pop();
    this.afterRestore();
  }

  redo() {
    this.commitEditing();
    if (!this.future.length) return;
    this.history.push(JSON.parse(JSON.stringify(this.objects)));
    this.objects = this.future.pop();
    this.afterRestore();
  }

  afterRestore() {
    if (this.selectedId && !this.get(this.selectedId)) this.selectedId = null;
    this.renderObjects();
    this.renderProps();
    this.changed();
  }

  updateUndo() {
    this.undoBtn.disabled = !this.history.length;
    this.redoBtn.disabled = !this.future.length;
  }

  changed() {
    this.version = (this.version || 0) + 1;
    this.updateUndo();
    this.onChange?.();
  }

  /** True when there are edits that have not been saved since the last export. */
  hasUnsavedEdits() {
    return this.objects.length > 0 && this.version !== this.savedVersion;
  }

  markSaved() { this.savedVersion = this.version; }

  onKey(e) {
    if (this.editingId) {
      if (e.key === 'Escape') { e.preventDefault(); this.escHandledAt = performance.now(); this.commitEditing(); this.stage.focus(); }
      return;
    }
    if (e.target.closest?.('input, select, textarea, .edit-props')) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); this.redo(); return; }
    if (e.key === 'Escape') {
      if (this.tool !== 'select' || this.selectedId) { e.preventDefault(); this.escHandledAt = performance.now(); this.setTool('select'); this.select(null); }
      return;
    }
    const o = this.selectedId && this.get(this.selectedId);
    if (!o) return;
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); this.removeSelected(); return; }
    if (e.key === 'Enter' && o.type === 'text') { e.preventDefault(); this.startEditing(o.id); return; }
    const step = e.shiftKey ? 10 : 1;
    const dir = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (dir) {
      e.preventDefault();
      this.pushHistory();
      if (LINE_TYPES.has(o.type)) { o.x1 += dir[0]; o.x2 += dir[0]; o.y1 += dir[1]; o.y2 += dir[1]; } else { o.x += dir[0]; o.y += dir[1]; }
      this.renderObjects();
      this.changed();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Public API                                                         */
  /* ------------------------------------------------------------------ */

  /** Snapshot for export. */
  getEdits() {
    this.commitEditing();
    return { objects: JSON.parse(JSON.stringify(this.objects.filter((o) => o.type !== 'text' || o.text.trim()))), assets: this.assets };
  }

  summary() {
    const pages = new Set(this.objects.map((o) => o.page));
    return { count: this.objects.length, pages: pages.size };
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.renderToken++;
    clearTimeout(this.renderTimer);
    this.ro?.disconnect();
    window.removeEventListener('cancel', this.cancelGuard, true);
    const c = this.canvasHolder.firstChild;
    if (c) releaseCanvas(c);
    this.assets.forEach((a) => URL.revokeObjectURL(a.url));
    try { this.doc?.destroy(); } catch { /* ignore */ }
  }
}

function labelOf(type) {
  return ({ text: 'Text', date: 'Date', replace: 'Replace text', whiteout: 'White-out', highlight: 'Highlight', rect: 'Box', line: 'Line', arrow: 'Arrow', image: 'Image', select: 'Select' })[type] || 'Item';
}

/** Plain text of a contenteditable element (div/br line breaks → \n). */
function readText(el) {
  return (el.innerText || '').replace(/ /g, ' ').replace(/\n$/, '');
}

/** Crop a drawing canvas to its inked area (with padding). Returns a new canvas or null. */
function trimCanvas(src) {
  const { width: w, height: hgt } = src;
  const data = src.getContext('2d').getImageData(0, 0, w, hgt).data;
  let x0 = w; let y0 = hgt; let x1 = -1; let y1 = -1;
  for (let y = 0; y < hgt; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > 10) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
  }
  if (x1 < 0) return null;
  const pad = 8;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(hgt - 1, y1 + pad);
  const out = document.createElement('canvas');
  out.width = x1 - x0 + 1; out.height = y1 - y0 + 1;
  out.getContext('2d').drawImage(src, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}
