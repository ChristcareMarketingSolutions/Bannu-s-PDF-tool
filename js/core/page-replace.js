/**
 * Replace Pages engine — turns a list of simple instructions into the new
 * page order, then writes it with pdf-lib.
 *
 * Instructions ("changes"), applied to the MAIN PDF's original page numbers:
 *   replace  main pages X with pages Y of an insert PDF
 *            • same count → swapped one-for-one, each in its own position
 *              (e.g. replace 5, 9 with B 2, 7 → 5←B2, 9←B7)
 *            • different count → all Y go where the first of X was
 *   remove   main pages X (nothing inserted)
 *   before   insert pages Y before main page N
 *   after    insert pages Y after main page N
 *
 * Inserted pages keep their own paper size and orientation (an A3 drawing
 * stays A3 inside an A4 report).
 */
import { loadPdfLibDoc } from './pdf-loader.js';
import { parseRangeGroups, parsePageList, throwIfAborted } from './utils.js';
import { friendlyMessage } from './errors.js';

export const CHANGE_ACTIONS = [
  { value: 'replace', label: 'Replace pages' },
  { value: 'remove', label: 'Remove pages' },
  { value: 'before', label: 'Insert before page' },
  { value: 'after', label: 'Insert after page' },
];

const needsInsert = (action) => action !== 'remove';
const singleAnchor = (action) => action === 'before' || action === 'after';

/** Ordered, de-duplicated list of 0-based pages ("5, 2-3" → [4, 1, 2]). */
function orderedPages(input, count) {
  const seen = new Set();
  const out = [];
  for (const i of parseRangeGroups(input, count).flat()) if (!seen.has(i)) { seen.add(i); out.push(i); }
  return out;
}

/**
 * Work out the result without touching any PDF.
 * @param {number} numPages pages in the main PDF
 * @param {{action:string, main:string, source?:string, pages?:string}[]} changes
 * @param {Map<string, {numPages:number, label:string}>} sources insert PDFs by id
 * @returns {{
 *   ok: boolean,
 *   errors: (string|null)[],                       per change
 *   removed: Set<number>,
 *   before: Map<number, {change:number, source:string, index:number}[]>,
 *   after: Map<number, {change:number, source:string, index:number}[]>,
 *   sequence: ({kind:'main', index:number} | {kind:'insert', change:number, source:string, index:number})[],
 *   inserts: number[][],                           per change: source pages (0-based) in insert order
 *   sourceOf: (string|undefined)[],                per change: insert PDF id
 * }}
 */
export function planChanges(numPages, changes, sources) {
  const errors = changes.map(() => null);
  const removed = new Set();
  const removedBy = new Map();
  const before = new Map();
  const after = new Map();
  const inserts = changes.map(() => []);
  const push = (map, at, item) => { if (!map.has(at)) map.set(at, []); map.get(at).push(item); };

  changes.forEach((c, k) => {
    try {
      const mainText = String(c.main || '').trim();
      if (!mainText) throw new Error(singleAnchor(c.action) ? 'Enter the page number of the main PDF.' : 'Enter which pages of the main PDF to change (or click them).');
      let mainPages;
      if (singleAnchor(c.action)) {
        mainPages = orderedPages(mainText, numPages);
        if (mainPages.length !== 1) throw new Error('Enter a single page number, e.g. 7.');
      } else {
        mainPages = parsePageList(mainText, numPages);
      }

      let ins = [];
      if (needsInsert(c.action)) {
        const src = sources.get(c.source);
        if (!src) throw new Error(sources.size ? 'Choose the PDF to take pages from.' : 'Add the PDF that has the new pages (below).');
        const pagesText = String(c.pages || '').trim();
        if (!pagesText) throw new Error(`Enter which pages of ${src.label} to insert (or click them).`);
        ins = orderedPages(pagesText, src.numPages);
      }
      inserts[k] = ins;

      if (c.action === 'replace' || c.action === 'remove') {
        const clash = mainPages.find((i) => removedBy.has(i));
        if (clash !== undefined) throw new Error(`Page ${clash + 1} is already changed by change ${removedBy.get(clash) + 1}.`);
        mainPages.forEach((i) => { removed.add(i); removedBy.set(i, k); });
      }

      const item = (index) => ({ change: k, source: c.source, index });
      if (c.action === 'replace') {
        if (ins.length === mainPages.length) mainPages.forEach((m, j) => push(before, m, item(ins[j])));
        else ins.forEach((i) => push(before, mainPages[0], item(i)));
      } else if (c.action === 'before') {
        ins.forEach((i) => push(before, mainPages[0], item(i)));
      } else if (c.action === 'after') {
        ins.forEach((i) => push(after, mainPages[0], item(i)));
      }
    } catch (err) {
      errors[k] = friendlyMessage(err);
      inserts[k] = [];
    }
  });

  const sequence = [];
  for (let i = 0; i < numPages; i++) {
    (before.get(i) || []).forEach((it) => sequence.push({ kind: 'insert', ...it }));
    if (!removed.has(i)) sequence.push({ kind: 'main', index: i });
    (after.get(i) || []).forEach((it) => sequence.push({ kind: 'insert', ...it }));
  }
  const ok = errors.every((e) => !e) && sequence.length > 0;
  return { ok, errors, removed, before, after, sequence, inserts, sourceOf: changes.map((c) => c.source) };
}

/**
 * Apply a plan to the main PDF (edited in place, so its bookmarks, links,
 * form fields and metadata are kept).
 * @param {{file: File, password?: string}} main
 * @param {Map<string, {file: File, password?: string}>} sources
 */
export async function applyPlan(main, sources, plan, { signal, onProgress } = {}) {
  onProgress?.(0.05, 'Reading the main PDF…');
  const doc = await loadPdfLibDoc(main.file, main.password, main.file.name);
  const origPages = doc.getPages();

  // Copy the needed pages of each insert PDF — one copy per change, so the
  // same source page can be used twice without sharing a page object.
  const copies = new Map(); // `${change}:${index}` -> PDFPage
  const bySource = new Map();
  plan.inserts.forEach((list, change) => {
    if (!list.length) return;
    const src = plan.sourceOf[change];
    if (!bySource.has(src)) bySource.set(src, []);
    bySource.get(src).push({ change, list });
  });
  let done = 0;
  for (const [id, groups] of bySource) {
    throwIfAborted(signal);
    const s = sources.get(id);
    onProgress?.(0.1 + 0.6 * (done / bySource.size), `Copying pages from ${s.file.name}…`);
    const srcDoc = await loadPdfLibDoc(s.file, s.password, s.file.name);
    for (const { change, list } of groups) {
      const copied = await doc.copyPages(srcDoc, list);
      list.forEach((index, j) => copies.set(`${change}:${index}`, copied[j]));
    }
    done++;
  }

  onProgress?.(0.75, 'Putting the pages in order…');
  let pos = 0;
  const insertAll = (items = []) => items.forEach((it) => { doc.insertPage(pos++, copies.get(`${it.change}:${it.index}`)); });
  for (let i = 0; i < origPages.length; i++) {
    throwIfAborted(signal);
    insertAll(plan.before.get(i));
    if (plan.removed.has(i)) doc.removePage(pos); else pos++;
    insertAll(plan.after.get(i));
  }
  try {
    doc.setProducer('Bannu\'s PDF Tool');
    doc.setModificationDate(new Date());
  } catch { /* optional */ }
  return doc;
}
