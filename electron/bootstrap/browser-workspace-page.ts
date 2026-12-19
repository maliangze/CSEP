import type { BrowserPageAction } from '../domain/browser-workspace'

/** Runs in a separate world inside the webpage. Only this fixed script is executable. */
export function browserPageScript(input: BrowserPageAction): string {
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
    if (input.action === 'authentication') {
      const body = (document.body?.innerText || '').slice(0, 10000);
      const loginText = /(?:login|sign[ -]?in|session has expired|\u767b\u5f55|\u8bf7\u5148\u767b\u5f55|\u767b\u5f55\u540e\u7ee7\u7eed)/i.test(body) &&
        /(?:login|signin|passport|sso|auth)/i.test(location.hostname + location.pathname);
      const controls = '[autocomplete~="one-time-code" i],iframe[title*="captcha" i],iframe[title*="challenge" i]';
      const loginPath = /(?:login|signin|passport|sso|auth)/i.test(location.hostname + location.pathname);
      if (!loginPath) return false;
      if ([...document.querySelectorAll(controls)].some(visible)) return true;
      return loginText && [...document.querySelectorAll('input[type=password],button,input[type=submit]')].some(visible);
      /*
        /^(?:请先登录|登录后继续|登录已过期|登录已失效|请拖动滑块.{0,20}|请完成安全验证|please (?:sign|log) in to continue|your session has expired|verify (?:that )?you are human)[。.!！]?$/i.test(line.trim()));
      */
    }
    const path = element => {
      const parts = [];
      for (let node = element; node; node = node.parentElement) {
        let index = 1;
        for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) index++;
        parts.unshift(':nth-child(' + index + ')');
      }
      return parts.join(' > ');
    };
    if (input.action === 'verify') {
      const entry = globalThis.__yuanjiPageRefs;
      const [element, label] = entry?.generation === input.generation ? entry.nodes[input.index] || [] : [];
      if (unsafeTarget(element) || !element.isConnected || !visible(element) || fingerprint(element) !== label ||
        element.matches(':disabled,[aria-disabled=true]') || (input.submit && protectedForm(element))) return null;
      return path(element);
    }
    const nodes = [];
    if (input.action === 'snapshot') globalThis.__yuanjiPageRefs = { generation: input.generation, nodes };
    const interactive = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[contenteditable=true]';
    for (const element of document.querySelectorAll(interactive)) {
      if (unsafeTarget(element) || !visible(element)) continue;
      nodes.push([element, fingerprint(element)]);
      if (nodes.length >= 160) break;
    }
    const controls = nodes.map(([element]) => ({
      path: path(element), role: element.getAttribute('role') || element.localName,
      label: name(element), ...(element.matches('a[href]') ? { url: webUrl(element.href) } : {}),
    }));
    const text = document.body?.innerText || '';
    const limited = text.slice(0, 10000).split('\\n').some(line =>
      /^(?:(?:抱歉\\s*[,，]?\\s*)?由于访问频繁.{0,30}|访问过于频繁.{0,20}|(?:请求|操作)过于频繁.{0,20}|too many requests)[。.!！]?$/i.test(line.trim()));
    return { text: text.slice(0, 16000), controls, limited };
  })()`
}
