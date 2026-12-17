import type { BrowserPageAction } from '../domain/browser-workspace'

export type BrowserPageGuard =
  | { action: 'verifyPointer' | 'verifyFocus'; generation: string; index: number; key?: string }
  | { action: 'verifyKey'; key?: string }

/** Runs in a separate world inside the webpage. Only this fixed script is executable. */
export function browserPageScript(input: BrowserPageAction | BrowserPageGuard): string {
  return `(() => {
    const input = ${JSON.stringify(input)};
    const tidy = value => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = element => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const name = element => tidy(element.getAttribute('aria-label') || element.labels?.[0]?.innerText ||
      element.getAttribute('alt') || element.getAttribute('placeholder') || element.innerText ||
      element.getAttribute('title')).slice(0, 240);
    const webUrl = value => {
      if (!value) return '';
      try {
        const url = new URL(value, location.href);
        if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url.href.slice(0, 4096);
      } catch {}
      return '';
    };
    const protectedField = 'input:is([type=password],[type=file]),[autocomplete~="one-time-code" i],[autocomplete~="current-password" i],' +
      '[autocomplete~="new-password" i],[autocomplete~="cc-number" i],[autocomplete~="cc-csc" i]';
    const protectedForm = element => {
      const form = element?.form || element?.closest('form');
      return !!form && [...form.elements].some(control => control.matches(protectedField));
    };
    const unsafeTarget = element => !element || element.closest(protectedField) || element.closest('label')?.control?.matches(protectedField) ||
      element.matches('iframe,frame,object,embed') || (element.matches('button,input') &&
        ['submit','image'].includes(element.type) && protectedForm(element));
    const safeKeyTarget = element => !unsafeTarget(element) &&
      (!(input.key === 'Enter' || input.key === ' ') || !protectedForm(element));
    const fingerprint = element => JSON.stringify([name(element), element.tagName, element.getAttribute('type'),
      element instanceof HTMLAnchorElement ? element.href : null, element.getAttribute('target'),
      element.getAttribute('formaction'), element.getAttribute('formmethod'), element.getAttribute('formtarget'),
      element.form?.action, element.form?.method, element.form?.target]);
    if (input.action === 'verifyKey') return safeKeyTarget(document.activeElement);
    if (['resolve','focus','select','check','verifyPointer','verifyFocus'].includes(input.action)) {
      const entry = globalThis.__yuanjiPageRefs;
      const [element, label] = entry?.generation === input.generation ? entry.nodes[input.index] || [] : [];
      if (unsafeTarget(element) || !element.isConnected || !visible(element) || fingerprint(element) !== label ||
        element.matches(':disabled,[aria-disabled=true]')) return null;
      const editable = element.matches('textarea,input:not([type]),input:is([type=text],[type=email],[type=search],[type=tel],[type=url],[type=number]),[contenteditable=true]')
        && !element.matches('[readonly]');
      if (input.action === 'verifyFocus') return editable && document.activeElement === element && safeKeyTarget(element);
      if (input.action === 'focus') {
        if (!editable) return null;
        element.focus({ preventScroll: true });
        if (document.activeElement !== element) return null;
        if (element.matches('input,textarea')) element.select();
        else {
          const range = document.createRange();
          range.selectNodeContents(element);
          getSelection().removeAllRanges();
          getSelection().addRange(range);
        }
        return { ready: true };
      }
      if (input.action === 'select') {
        if (!element.matches('select')) return null;
        const options = [...element.options].filter(option => !option.disabled && !option.closest('optgroup[disabled]'));
        const chosen = input.values.map(value => options.find(option => option.value === value || option.label === value));
        if (!chosen.length || chosen.some(option => !option) || (!element.multiple && chosen.length > 1)) return null;
        for (const option of element.options) option.selected = chosen.includes(option);
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        return { ready: true };
      }
      if (input.action === 'check') {
        if (!element.matches('input:is([type=checkbox],[type=radio])')) return null;
        const checked = input.values[0] === 'true';
        if (element.checked !== checked) element.click();
        return element.checked === checked ? { ready: true } : null;
      }
      if (input.action === 'resolve') element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      const rect = element.getBoundingClientRect();
      const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
      const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
      const hit = document.elementFromPoint(x, y);
      if (unsafeTarget(hit) || !element.contains(hit)) return null;
      return { x, y };
    }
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
    const nodes = [];
    if (input.action === 'snapshot') globalThis.__yuanjiPageRefs = { generation: input.generation, nodes };
    const interactive = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[contenteditable=true]';
    for (const element of document.querySelectorAll(interactive)) {
      if (unsafeTarget(element) || !visible(element)) continue;
      nodes.push([element, fingerprint(element)]);
      if (nodes.length >= 160) break;
    }
    const controls = nodes.map(([element], index) => ({
      ref: 'e' + (index + 1), role: element.getAttribute('role') || element.localName,
      label: name(element), ...(element.matches('a[href]') ? { url: webUrl(element.href) } : {}),
    }));
    const text = document.body?.innerText || '';
    const limited = text.slice(0, 10000).split('\\n').some(line =>
      /^(?:(?:抱歉\\s*[,，]?\\s*)?由于访问频繁.{0,30}|访问过于频繁.{0,20}|(?:请求|操作)过于频繁.{0,20}|too many requests)[。.!！]?$/i.test(line.trim()));
    return { text: text.slice(0, 16000), controls, limited };
  })()`
}
