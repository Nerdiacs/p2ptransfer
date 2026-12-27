import { el } from './dom.js';

/** Shared decorative brand image; __LOGO_URL__ is injected by tools/minify. */
export function brandLogo() {
  return el('img', {
    class: 'brand-logo',
    src: __LOGO_URL__,
    alt: '',
    width: '30',
    height: '30',
    decoding: 'async',
  });
}
