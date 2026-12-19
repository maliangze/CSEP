import type { BrowserPageAction } from '../../domain/browser-workspace'

// Only fixed, parameterized extensions are forwarded to browser_evaluate.
export function workspaceExtension(input: Extract<BrowserPageAction, { action: 'scroll' | 'extract' }>): string {
  return `() => {
    const input = ${JSON.stringify(input)};
    const tidy = value => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = element => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const webUrl = value => {
      if (!value) return '';
      try {
        const url = new URL(value, location.href);
        if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url.href.slice(0, 4096);
      } catch {}
      return '';
    };
    if (input.action === 'scroll') {
      const element = input.container === 'body' || input.container === 'html' ? document.scrollingElement : document.querySelector(input.container);
      if (!element) return { found: false };
      element.scrollBy({ top: element.clientHeight * (input.direction === 'up' ? -0.82 : 0.82), behavior: 'instant' });
      return { found: true, top: element.scrollTop, atEnd: element.scrollTop + element.clientHeight >= element.scrollHeight - 2 };
    }
    if (input.action === 'extract') {
      const container = document.querySelector(input.container);
      if (!container) return { found: false };
      const elements = input.item ? container.querySelectorAll(input.item) : [container];
      const rows = [];
      const offset = input.offset || 0;
      for (let index = offset; index < elements.length && index < offset + (input.limit || 20); index++) {
        const element = elements[index];
        if (!visible(element)) continue;
        const row = Object.create(null);
        for (const field of input.fields) {
          const value = field.selector ? element.querySelector(field.selector) : element;
          if (!value || !visible(value) || value.closest('input,textarea,select,[contenteditable]:not([contenteditable=false])')) {
            row[field.key] = null;
          } else if (field.kind === 'text') {
            row[field.key] = tidy(value.innerText).slice(0, 1000);
          } else {
            const address = webUrl(field.kind === 'link' ? value.href : value.currentSrc);
            const url = address ? new URL(address) : null;
            row[field.key] = url ? url.origin + url.pathname : null;
          }
        }
        rows.push(row);
      }
      return { found: true, total: elements.length, rows };
    }
  }`
}
