// Small DOM builder. Text is always assigned through textContent; this app
// never interprets network or file data as HTML.
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'text') node.textContent = String(value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === 'class') node.className = value;
      else if (key === 'dataset') {
        for (const [dk, dv] of Object.entries(value)) if (dv !== null && dv !== undefined) node.dataset[dk] = String(dv);
      } else if (key === 'value') node.value = String(value);
      else if (key === 'disabled' || key === 'hidden' || key === 'readOnly' || key === 'required' || key === 'selected' || key === 'multiple' || key === 'open') {
        if (value) node.setAttribute(key === 'readOnly' ? 'readonly' : key, '');
        else node.removeAttribute(key);
      } else if (typeof value === 'boolean') {
        if (value) node.setAttribute(key, '');
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }
  append(node, children);
  return node;
}

export function append(parent, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    parent.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return parent;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

export function on(target, type, handler, options) {
  target.addEventListener(type, handler, options);
  return () => target.removeEventListener(type, handler, options);
}

export function setStatusPill(node, state, text) {
  if (!node) return;
  if (!state) {
    node.hidden = true;
    node.removeAttribute('data-state');
    return;
  }
  node.hidden = false;
  node.dataset.state = state;
  const label = node.querySelector('[data-status-text]');
  if (label) label.textContent = text;
}

export function safeExternalLink(href, text, attrs = {}) {
  // Only local, server-generated paths are passed here.
  return el('a', { href, ...attrs }, text);
}
