// Shared desktop pagination helpers for host and guest lists.
import { el } from './dom.js';
import { t } from '../i18n/index.js';

export function pageSlice(items, size, requested, compact) {
  if (compact) return { items: Array.from(items), page: 1, pages: 1 };
  const pages = Math.max(1, Math.ceil(items.length / size));
  const page = Math.min(pages, Math.max(1, Number.isFinite(requested) ? Math.trunc(requested) : 1));
  return { items: items.slice((page - 1) * size, page * size), page, pages };
}

export function renderPager(page, pages, pagerKey, onPage) {
  return el('div', { class: 'pager', dataset: { [pagerKey]: '' } },
    el('button', {
      type: 'button', class: 'btn btn-ghost btn-small pager-btn', text: t('app.prevPage'),
      disabled: page <= 1, onclick: () => onPage(page - 1),
    }),
    el('span', { class: 'pager-label', text: t('app.pageStatus', { page, pages }) }),
    el('button', {
      type: 'button', class: 'btn btn-ghost btn-small pager-btn', text: t('app.nextPage'),
      disabled: page >= pages, onclick: () => onPage(page + 1),
    }),
  );
}

export function fitPageSize(viewport, rowSelector, rowUnit, pageSize, gap = 8) {
  if (!viewport) return { unit: rowUnit, size: pageSize };
  const rows = Array.from(viewport.querySelectorAll(rowSelector));
  let nextUnit = rowUnit;
  if (rows.length) {
    const tallest = Math.max(...rows.map((row) => row.offsetHeight));
    if (tallest > nextUnit) nextUnit = tallest;
  }
  if (!nextUnit || viewport.clientHeight <= 0) return { unit: nextUnit, size: pageSize };
  return { unit: nextUnit, size: Math.max(1, Math.floor((viewport.clientHeight + gap) / (nextUnit + gap))) };
}
