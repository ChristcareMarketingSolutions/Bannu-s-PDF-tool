/**
 * Replace Pages — split-and-merge in one step: remove pages from a main PDF
 * and put pages from other PDFs in their place (or insert them anywhere).
 * Pages keep their own paper size, so an A3 drawing can go into an A4 report.
 */
import { h, clear } from '../core/dom.js';
import { createPageTool } from '../core/page-tool.js';
import { button, dropzone, field, select, textInput } from '../core/ui.js';
import { openWithPdfjs } from '../core/pdf-loader.js';
import { RenderQueue, renderThumbnailBlob } from '../core/render.js';
import { readPageSizes, sizeMix } from '../core/paper.js';
import { CHANGE_ACTIONS, planChanges, applyPlan } from '../core/page-replace.js';
import { saveToBlob } from '../core/pdf-tools.js';
import { outputName, plural, uid, isPdfFile } from '../core/utils.js';
import { AppError, friendlyMessage, logError, isAbortError } from '../core/errors.js';

const LETTERS = 'BCDEFGHIJKLMNOPQRSTUVWXYZ';
const STRIP_THUMB = 120;

/** Set while the tool is open: what a click on a main-PDF thumbnail does. */
let onMainClick = null;

/** Toggle a page (0-based) in a page-list text, keeping the typed order. */
function togglePage(text, index, count) {
  const parts = String(text || '').split(/[,;\s]+/).map((t) => t.trim()).filter(Boolean);
  const singles = [];
  let expandable = true;
  for (const t of parts) {
    const m = t.replace(/[–—]/g, '-').match(/^(\d+)(?:-(\d+)?)?$/);
    if (!m) { expandable = false; break; }
    const a = Number(m[1]);
    const b = m[2] !== undefined ? Number(m[2]) : (t.includes('-') ? count : a);
    for (let n = a; n <= b && n - a < 5000; n++) singles.push(n - 1);
  }
  if (!expandable) return text;
  const list = singles.filter((v, i) => singles.indexOf(v) === i);
  const at = list.indexOf(index);
  if (at >= 0) list.splice(at, 1); else list.push(index);
  return compactOrdered(list);
}

/** [4,5,6,1] → "5-7, 2" (runs compressed, order kept). */
function compactOrdered(list) {
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const start = list[i];
    let end = start;
    while (i + 1 < list.length && list[i + 1] === end + 1) end = list[++i];
    out.push(start === end ? `${start + 1}` : `${start + 1}-${end + 1}`);
  }
  return out.join(', ');
}

export default function mount(ctx) {
  return createPageTool(ctx, {
    actionLabel: 'Build new PDF',
    actionIcon: 'swap',
    progressLabel: 'Building your PDF...',
    dropHint: 'or click to browse — this is the main PDF; you add the PDF with the new pages next',
    features: { remove: true, removeLabel: 'Replaced / removed', onActivate: (src) => onMainClick?.(src) },

    options({ viewer, numPages, messages }) {
      /* ---------------- State ---------------- */
      const sources = new Map(); // id -> {id, label, file, password, numPages, doc, sizes, queue, el, strip}
      const changes = [{ id: uid('chg'), action: 'replace', main: '', source: '', pages: '' }];
      let active = changes[0].id;
      let mainSizes = null;
      let plan = null;
      let syncing = false;

      onMainClick = (src) => {
        const c = changes.find((x) => x.id === active) || changes[0];
        if (!c) return;
        c.main = (c.action === 'before' || c.action === 'after') ? String(src + 1) : togglePage(c.main, src, numPages);
        renderChanges();
      };

      // Paper sizes of the main PDF (labels on thumbnails + result summary).
      readPageSizes(viewer.doc, { isCancelled: () => viewer.destroyed }).then((sizes) => {
        if (viewer.destroyed) return;
        mainSizes = sizes;
        viewer.setPageInfo(sizes);
        mainMix.textContent = `Main PDF: ${sizeMix(sizes)}`;
        refresh();
      }).catch((err) => logError('page sizes', err));

      // Release insert PDFs together with the viewer.
      const destroyViewer = viewer.destroy.bind(viewer);
      viewer.destroy = () => {
        sources.forEach((s) => { s.queue.destroy(); s.observer?.disconnect(); s.urls.forEach((u) => URL.revokeObjectURL(u)); s.doc?.destroy(); });
        sources.clear();
        onMainClick = null;
        destroyViewer();
      };

      /* ---------------- Insert PDFs ---------------- */
      const sourcesEl = h('div', { class: 'rp-sources' });
      const addZone = dropzone({
        accept: 'application/pdf,.pdf',
        multiple: true,
        compact: true,
        title: 'Add the PDF with the new pages',
        buttonLabel: 'Add PDF',
        onFiles: (files) => addSources(files),
      });

      async function addSources(files) {
        for (const file of files) {
          if (!isPdfFile(file)) { messages.error(`"${file.name}" is not a PDF.`); continue; }
          if (sources.size >= LETTERS.length) break;
          try {
            const { doc, password, numPages: n } = await openWithPdfjs(file, { signal: ctx.signal });
            if (viewer.destroyed) { doc.destroy(); return; }
            const used = new Set([...sources.values()].map((s) => s.label));
            const label = [...LETTERS].find((l) => !used.has(l));
            const s = { id: uid('src'), label, file, password, numPages: n, doc, sizes: null, queue: new RenderQueue(2), urls: [] };
            sources.set(s.id, s);
            s.sizes = await readPageSizes(doc);
            buildSourceCard(s);
            // Point the current change (or any change without a file) at the new PDF.
            changes.forEach((c) => { if (!sources.has(c.source)) c.source = s.id; });
            messages.clear();
          } catch (err) {
            if (isAbortError(err)) return;
            messages.error(friendlyMessage(err));
          }
        }
        renderChanges();
      }

      function buildSourceCard(s) {
        const strip = h('ul', { class: 'rp-strip', 'aria-label': `Pages of ${s.file.name}` });
        s.observer = new IntersectionObserver((entries) => {
          entries.forEach((e) => { if (e.isIntersecting) loadThumb(s, Number(e.target.dataset.index)); });
        }, { root: strip, rootMargin: '0px 400px' });
        for (let i = 0; i < s.numPages; i++) {
          const size = s.sizes[i];
          const btn = h('button', { type: 'button', class: 'rp-page', title: `${s.label} page ${i + 1} — ${size.long}. Click to add to the selected change.`, onClick: () => onSourceClick(s, i) },
            h('span', { class: 'rp-frame' }, h('img', { alt: '', draggable: 'false' }), h('span', { class: 'rp-order', 'aria-hidden': 'true' })),
            h('span', { class: 'rp-num' }, `${i + 1}`, h('span', { class: 'thumb-info' }, size.short)));
          const li = h('li', { dataset: { index: String(i) } }, btn);
          strip.append(li);
          s.observer.observe(li);
        }
        s.strip = strip;
        s.el = h('div', { class: 'rp-source' },
          h('div', { class: 'rp-source-head' },
            h('span', { class: 'rp-letter', 'aria-hidden': 'true' }, s.label),
            h('div', { class: 'rp-source-text' },
              h('p', { class: 'rp-source-name', title: s.file.name }, s.file.name),
              h('p', { class: 'field-hint' }, `${plural(s.numPages, 'page')} · ${sizeMix(s.sizes)}`)),
            button(`Remove ${s.file.name}`, { variant: 'ghost', size: 'sm', iconOnly: true, iconName: 'x', onClick: () => removeSource(s) })),
          strip);
        sourcesEl.append(s.el);
      }

      function loadThumb(s, i) {
        const img = s.strip.querySelector(`li[data-index="${i}"] img`);
        if (!img || img.src) return;
        s.queue.add(i, async () => {
          const { blob } = await renderThumbnailBlob(s.doc, i + 1, STRIP_THUMB);
          if (viewer.destroyed || !sources.has(s.id)) return;
          const url = URL.createObjectURL(blob);
          s.urls.push(url);
          img.src = url;
          img.closest('.rp-frame').classList.add('is-loaded');
        }).catch((err) => { if (!isAbortError(err)) logError('thumbnail', err); });
      }

      function removeSource(s) {
        s.queue.destroy();
        s.observer.disconnect();
        s.urls.forEach((u) => URL.revokeObjectURL(u));
        s.doc.destroy();
        s.el.remove();
        sources.delete(s.id);
        const first = sources.keys().next().value || '';
        changes.forEach((c) => { if (c.source === s.id) { c.source = first; c.pages = ''; } });
        renderChanges();
      }

      function onSourceClick(s, i) {
        let c = changes.find((x) => x.id === active) || changes[0];
        if (c.action === 'remove') c.action = 'replace';
        if (c.source !== s.id) { c.source = s.id; c.pages = ''; }
        c.pages = togglePage(c.pages, i, s.numPages);
        renderChanges();
      }

      /* ---------------- Changes list ---------------- */
      const changesEl = h('ol', { class: 'rp-changes' });
      const addChangeBtn = button('Add another change', {
        variant: 'secondary', size: 'sm', iconName: 'plus',
        onClick: () => {
          const c = { id: uid('chg'), action: 'replace', main: '', source: changes.at(-1)?.source || sources.keys().next().value || '', pages: '' };
          changes.push(c);
          active = c.id;
          renderChanges();
          changesEl.querySelector(`[data-id="${c.id}"] input`)?.focus();
        },
      });

      function renderChanges() {
        clear(changesEl);
        changes.forEach((c, k) => {
          const isActive = c.id === active;
          const action = select(CHANGE_ACTIONS, c.action, { 'aria-label': `Change ${k + 1}: action` });
          const single = c.action === 'before' || c.action === 'after';
          const main = textInput({ value: c.main, placeholder: single ? 'e.g. 7' : 'e.g. 5, 9 or 12-14', 'aria-label': `Change ${k + 1}: main PDF pages` });
          const srcSel = select(
            sources.size ? [...sources.values()].map((s) => ({ value: s.id, label: `${s.label} — ${s.file.name}` })) : [{ value: '', label: 'Add a PDF below first' }],
            sources.has(c.source) ? c.source : (sources.keys().next().value || ''),
            { 'aria-label': `Change ${k + 1}: PDF to take pages from`, disabled: !sources.size },
          );
          const pages = textInput({ value: c.pages, placeholder: 'e.g. 2 or 3-4', 'aria-label': `Change ${k + 1}: pages to insert` });
          const err = h('p', { class: 'rp-error', role: 'alert' });

          action.addEventListener('change', () => { c.action = action.value; if (c.action === 'before' || c.action === 'after') c.main = c.main.split(/[,\s-]/)[0] || ''; renderChanges(); });
          main.addEventListener('input', () => { c.main = main.value; refresh(); });
          srcSel.addEventListener('change', () => { c.source = srcSel.value; c.pages = ''; renderChanges(); });
          pages.addEventListener('input', () => { c.pages = pages.value; refresh(); });

          const insertRow = c.action === 'remove' ? null : h('div', { class: 'rp-row' },
            h('span', { class: 'rp-word' }, c.action === 'replace' ? 'with' : 'insert'),
            sources.size > 1 ? srcSel : h('span', { class: 'rp-src-fixed' }, sources.size ? `${[...sources.values()][0].label} pages` : 'pages of the added PDF'),
            pages);
          const mainLabel = { replace: 'Main pages', remove: 'Main pages', before: 'Before main page', after: 'After main page' }[c.action];

          const li = h('li', {
            class: `rp-change${isActive ? ' is-active' : ''}`,
            dataset: { id: c.id },
            onFocusin: () => { if (active !== c.id) { active = c.id; markActive(); refresh(); } },
            onPointerdown: () => { if (active !== c.id) { active = c.id; markActive(); refresh(); } },
          },
          h('div', { class: 'rp-change-head' },
            h('span', { class: 'rp-step' }, String(k + 1)),
            action,
            changes.length > 1 ? button(`Delete change ${k + 1}`, { variant: 'ghost', size: 'sm', iconOnly: true, iconName: 'x', onClick: () => { changes.splice(k, 1); if (active === c.id) active = changes[Math.max(0, k - 1)].id; renderChanges(); } }) : null),
          h('div', { class: 'rp-row' }, h('span', { class: 'rp-word' }, mainLabel), main),
          insertRow,
          err);
          changesEl.append(li);
        });
        refresh();
      }

      function markActive() {
        changesEl.querySelectorAll('.rp-change').forEach((li) => li.classList.toggle('is-active', li.dataset.id === active));
      }

      /* ---------------- Summary ---------------- */
      const mainMix = h('p', { class: 'field-hint' }, 'Reading page sizes…');
      const summary = h('div', { class: 'rp-summary', 'aria-live': 'polite' });

      function refresh() {
        const srcInfo = new Map([...sources.values()].map((s) => [s.id, { numPages: s.numPages, label: `PDF ${s.label}` }]));
        plan = planChanges(numPages, changes, srcInfo);
        changesEl.querySelectorAll('.rp-change').forEach((li, k) => { li.querySelector('.rp-error').textContent = plan.errors[k] || ''; });

        // Main thumbnails: show replaced / removed pages.
        if (!syncing) {
          syncing = true;
          const removed = [...plan.removed];
          if (removed.length < numPages) viewer.markRemovedSources(removed);
          syncing = false;
        }

        // Picked pages in the insert strips (for the selected change).
        const c = changes.find((x) => x.id === active);
        const k = changes.indexOf(c);
        sources.forEach((s) => s.strip.querySelectorAll('.rp-page').forEach((b, i) => {
          const at = c && c.source === s.id && c.action !== 'remove' ? (plan.inserts[k] || []).indexOf(i) : -1;
          b.classList.toggle('is-picked', at >= 0);
          b.querySelector('.rp-order').textContent = at >= 0 ? String(at + 1) : '';
          b.setAttribute('aria-pressed', String(at >= 0));
        }));

        // Result overview.
        clear(summary);
        const seq = plan.sequence;
        if (!seq.length) { summary.append(h('p', { class: 'rp-error' }, 'Every page would be removed — at least one page must remain.')); return; }
        const runs = [];
        for (const it of seq) {
          const key = it.kind === 'main' ? 'main' : `ins:${it.source}`;
          const last = runs.at(-1);
          if (last && last.key === key && last.pages.at(-1) + 1 === it.index) last.pages.push(it.index);
          else runs.push({ key, kind: it.kind, source: it.source, pages: [it.index] });
        }
        const sizes = seq.map((it) => (it.kind === 'main' ? mainSizes?.[it.index] : sources.get(it.source)?.sizes[it.index])).filter(Boolean);
        const changed = plan.removed.size || seq.some((it) => it.kind === 'insert');
        summary.append(
          h('p', { class: 'summary' }, `Result: ${plural(seq.length, 'page')}${sizes.length === seq.length ? ` (${sizeMix(sizes)})` : ''}${changed ? '' : ' — no changes yet'}`),
          h('ol', { class: 'rp-runs', 'aria-label': 'New page order' }, runs.map((r) => {
            const span = r.pages.length > 1 ? `${r.pages[0] + 1}–${r.pages.at(-1) + 1}` : `${r.pages[0] + 1}`;
            if (r.kind === 'main') return h('li', { class: 'rp-run' }, `Main ${span}`);
            const s = sources.get(r.source);
            const sz = [...new Set(r.pages.map((i) => s?.sizes[i]?.short))].join('/');
            return h('li', { class: 'rp-run is-insert', title: s?.file.name }, `${s?.label ?? '?'} ${span}`, sz ? h('span', { class: 'thumb-info' }, sz) : null);
          })));
      }

      renderChanges();

      return {
        el: h('div', { class: 'options rp-options' },
          h('p', { class: 'field-hint' }, 'Click a change below, then click pages: on the left for the main PDF, in the strip for the new pages.'),
          mainMix,
          changesEl,
          addChangeBtn,
          h('fieldset', { class: 'options-group' },
            h('legend', { class: 'field-label' }, 'PDFs with the new pages'),
            sourcesEl,
            addZone.el),
          summary),
        read() {
          if (!plan) throw new AppError('Please wait a moment.', 'input');
          const firstErr = plan.errors.findIndex(Boolean);
          if (firstErr >= 0) throw new AppError(`Change ${firstErr + 1}: ${plan.errors[firstErr]}`, 'input');
          if (!plan.sequence.length) throw new AppError('Every page would be removed — at least one page must remain.', 'input');
          if (!plan.removed.size && !plan.sequence.some((it) => it.kind === 'insert')) throw new AppError('Add at least one change first.', 'input');
          return { plan, sources: new Map([...sources].map(([id, s]) => [id, { file: s.file, password: s.password }])), changes: changes.length };
        },
        onViewerChange() { /* the viewer only reflects the plan */ },
      };
    },

    async run({ file, password, options, progress, signal }) {
      const { plan, sources } = options;
      const doc = await applyPlan({ file, password }, sources, plan, { signal, onProgress: (f, label) => progress.set(f * 0.9, label) });
      progress.set(0.92, 'Saving…');
      const blob = await saveToBlob(doc);
      progress.set(1, 'Done');
      const inserted = plan.sequence.filter((it) => it.kind === 'insert').length;
      const removedOnly = plan.removed.size;
      return {
        files: [{ blob, name: outputName(file.name, 'updated') }],
        message: `New PDF ready: ${plural(doc.getPageCount(), 'page')} — ${plural(removedOnly, 'page')} taken out, ${plural(inserted, 'page')} put in.`,
        note: 'Inserted pages keep their own paper size and orientation. Bookmarks and links of the main PDF are kept; any that pointed to a removed page no longer go anywhere.',
      };
    },
  });
}
