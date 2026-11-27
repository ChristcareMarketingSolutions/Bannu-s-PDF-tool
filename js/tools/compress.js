/**
 * Compress PDF — UI around js/core/compress-engine.js.
 */
import { h } from '../core/dom.js';
import { createPageTool } from '../core/page-tool.js';
import { uid } from '../core/utils.js';
import { checkbox, field } from '../core/ui.js';
import { AppError } from '../core/errors.js';
import { compressPdf, COMPRESSION_LEVELS } from '../core/compress-engine.js';
import { formatBytes, outputName } from '../core/utils.js';

export default function mount(ctx) {
  return createPageTool(ctx, {
    actionLabel: 'Compress PDF',
    actionIcon: 'compress',
    progressLabel: 'Compressing PDF...',
    noViewer: true,

    options({ file }) {
      const name = uid('level');
      let level = 'recommended';
      const MB = 1048576;
      const currentMB = file.size / MB;
      const suggested = Math.max(0.1, Math.floor(currentMB * 0.9 * 10) / 10);
      const targetInput = h('input', { type: 'number', class: 'input', min: '0.1', step: '0.1', value: String(suggested), inputmode: 'decimal', 'aria-describedby': 'target-hint' });
      const allowRaster = checkbox('If needed, convert pages to images (text no longer selectable)', true);
      const targetBox = h('div', { class: 'target-box', hidden: true },
        field('Maximum size (MB)', targetInput, `Current size ${currentMB.toFixed(currentMB < 10 ? 2 : 1)} MB. The gentlest compression that fits is used.`),
        allowRaster.el);
      const cards = Object.entries(COMPRESSION_LEVELS).map(([key, l]) => {
        const input = h('input', { type: 'radio', name, value: key, checked: key === level, class: 'sr-only' });
        input.addEventListener('change', () => { if (input.checked) { level = key; targetBox.hidden = key !== 'target'; if (key === 'target') targetInput.focus(); } });
        return h('label', { class: 'level-card' }, input,
          h('span', { class: 'level-head' }, h('span', { class: 'level-name' }, l.label), h('span', { class: 'level-title' }, l.title)),
          h('span', { class: 'level-desc' }, l.description));
      });
      return {
        el: h('div', { class: 'options' },
          h('p', { class: 'summary' }, `Current size: ${formatBytes(file.size)}`),
          h('fieldset', { class: 'level-group' }, h('legend', { class: 'field-label' }, 'Compression level'), cards),
          targetBox,
          h('p', { class: 'muted small' }, 'Results depend on the content. PDFs with many photos or scans shrink the most; text-only PDFs are often already compact.')),
        read: () => {
          if (level !== 'target') return { level };
          const mb = Number(String(targetInput.value).replace(',', '.'));
          if (!(mb > 0)) throw new AppError('Please enter the maximum size in MB, for example 50.', 'input');
          return { level, targetBytes: Math.floor(mb * MB), allowRasterize: allowRaster.input.checked };
        },
      };
    },

    async run({ file, password, options, progress, signal }) {
      const { blob, originalSize, reduced, details, targetMet } = await compressPdf({ file, password, ...options, progress, signal });
      progress.set(1, 'Done');
      const saving = Math.round((1 - blob.size / originalSize) * 100);
      if (options.level === 'target') {
        const t = formatBytes(options.targetBytes);
        return {
          files: [{ blob, name: outputName(file.name, 'compressed') }],
          message: originalSize <= options.targetBytes && !reduced
            ? `Your PDF is already under ${t}, so it is provided unchanged.`
            : targetMet
              ? `Done — your PDF is now ${formatBytes(blob.size)}, under your ${t} target.`
              : reduced
                ? `We could not reach ${t}. The smallest we could make it is ${formatBytes(blob.size)}.`
                : `We could not make this PDF smaller than its current size, so it is provided unchanged.`,
          stats: [`${formatBytes(originalSize)} → ${formatBytes(blob.size)}`, reduced ? `−${saving}%` : 'no change', `target ${t}`],
          note: [details, targetMet === false && !options.allowRasterize ? 'Tip: allow converting pages to images to go smaller.' : '', targetMet === false && options.allowRasterize ? 'Tip: split the PDF into two parts (Split PDF) to meet a strict upload limit.' : ''].filter(Boolean).join(' ') || undefined,
        };
      }
      return {
        files: [{ blob, name: outputName(file.name, 'compressed') }],
        message: reduced
          ? `Your PDF is now ${saving}% smaller.`
          : options.level === 'strong'
            ? 'Converting the pages to images made this PDF bigger, even at low resolution — it is mostly vector drawings or text, which are already compact. Your original file is provided unchanged.'
            : 'This PDF is already well optimised — we could not make it smaller with this level, so your original file is provided unchanged.',
        stats: [`${formatBytes(originalSize)} → ${formatBytes(blob.size)}`, reduced ? `−${saving}%` : 'no change'],
        note: details || undefined,
      };
    },
  });
}
