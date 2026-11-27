/**
 * Edit PDF — add text, white-out, highlights, shapes, images, signatures and
 * dates, or replace existing text. Edits are written into the original PDF
 * with pdf-lib; untouched content stays exactly as it was.
 */
import { h } from '../core/dom.js';
import { createPageTool } from '../core/page-tool.js';
import { PdfEditor } from '../core/pdf-editor.js';
import { loadPdfLibDoc } from '../core/pdf-loader.js';
import { applyEdits } from '../core/pdf-edit-export.js';
import { saveToBlob } from '../core/pdf-tools.js';
import { outputName, plural } from '../core/utils.js';
import { AppError } from '../core/errors.js';

export default function mount(ctx) {
  return createPageTool(ctx, {
    actionLabel: 'Save PDF',
    actionIcon: 'download',
    progressLabel: 'Saving your edits...',
    dropHint: 'or click to browse — edit text, white-out, sign and annotate on this device',
    editor: ({ doc, numPages, onChange }) => {
      const editor = new PdfEditor({ doc, numPages, onChange });
      ctx.setCloseGuard?.(() => (!editor.destroyed && editor.hasUnsavedEdits() ? 'You have unsaved edits in this PDF. Close without saving?' : null));
      return editor;
    },

    options({ viewer }) {
      const summary = h('p', { class: 'summary', 'aria-live': 'polite' });
      const refresh = () => {
        const { count, pages } = viewer.summary();
        summary.textContent = count ? `${plural(count, 'edit')} on ${plural(pages, 'page')}.` : 'No edits yet — pick a tool above the page.';
      };
      queueMicrotask(refresh);
      return {
        el: h('div', { class: 'options' },
          summary,
          h('ul', { class: 'edit-help' },
            h('li', {}, h('strong', {}, 'Replace text: '), 'click a line of the PDF’s own text to cover it and type the new wording.'),
            h('li', {}, h('strong', {}, 'White-out: '), 'hides anything underneath in the saved file (it is covered, not deleted).'),
            h('li', {}, h('strong', {}, 'Shortcuts: '), 'Ctrl+Z undo, Ctrl+Y redo, Del delete, arrow keys nudge, Esc deselect.')),
          h('p', { class: 'field-hint' }, 'Text uses the standard PDF fonts (Helvetica, Times, Courier). Characters outside the Latin set, such as ₹, cannot be printed — type "Rs." instead.')),
        read() {
          const edits = viewer.getEdits();
          if (!edits.objects.length) throw new AppError('Make at least one edit before saving.', 'input');
          return edits;
        },
        onViewerChange: refresh,
      };
    },

    async run({ file, password, viewer, options, progress, signal }) {
      progress.indeterminate('Reading PDF…');
      const doc = await loadPdfLibDoc(file, password, file.name);
      await applyEdits(doc, options.objects, options.assets, { signal, onProgress: (f) => progress.set(f * 0.85, 'Applying edits…') });
      progress.set(0.9, 'Saving…');
      const blob = await saveToBlob(doc);
      viewer.markSaved();
      progress.set(1, 'Done');
      const pages = new Set(options.objects.map((o) => o.page)).size;
      return {
        files: [{ blob, name: outputName(file.name, 'edited') }],
        message: `${plural(options.objects.length, 'edit')} saved on ${plural(pages, 'page')}.`,
        note: options.objects.some((o) => o.type === 'whiteout')
          ? 'White-out covers content visually. The covered text can still exist inside the file — for confidential material, also use Compress → Strong (rasterise) before sharing.'
          : undefined,
      };
    },
  });
}
