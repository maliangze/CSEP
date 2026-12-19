import type { BrowserPageAction } from '../domain/browser-workspace'
import { cursorScript } from './browser-workspace-cursor'

/** Runs in a separate world inside the webpage. Only this fixed script is executable. */
export function browserPageScript(input: BrowserPageAction, visibleTab = false): string {
  return `(async () => {
    const input = ${JSON.stringify(input)};
    const tidy = value => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = element => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const name = element => tidy(element.getAttribute('aria-label') || element.labels?.[0]?.innerText ||
      element.getAttribute('alt') || element.getAttribute('placeholder') || element.innerText ||
      element.getAttribute('title')).slice(0, 160);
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
    const eye = '[class*="eye" i],[class*="unmask" i],[class*="reveal" i],[title*="查看完整"],[title*="显示完整"],[aria-label*="查看完整"],[aria-label*="显示完整"]';
    const masked = /[*＊•●]{2,}/;
    const disclosure = element => {
      if (!element.matches(eye) && !element.querySelector(eye) &&
          !/查看|显示|展开|明文|完整|reveal|show (?:full|details)/i.test(name(element))) return;
      if (protectedForm(element)) return;
      for (let node = element.parentElement, depth = 0; node && node !== document.body && depth < 4; node = node.parentElement, depth++) {
        if (!node.isConnected || !visible(node) || node.querySelector(protectedField)) return;
        const value = tidy(node.innerText);
        if (value.length > 240) return;
        if (masked.test(value)) return { node, value };
        if (node.matches('tr,li,[role=row]')) return;
      }
    };
    const calendar = '[class*="calendar" i],[class*="datepicker" i],[class*="date-picker" i],[class*="picker-panel" i],[class*="date-table" i]';
    const calendarDay = element => {
      if (!element.matches('td,[role=gridcell],button,[data-date],[class*="day" i]') ||
          !element.closest(calendar + ',[role=grid]') || !/^\\d{1,2}$/.test(tidy(element.textContent))) return;
      for (const attr of ['data-date','title','aria-label']) {
        const parts = /^(\\d{4})[-/年](\\d{1,2})[-/月](\\d{1,2})日?$/.exec(tidy(element.getAttribute(attr)));
        if (parts && Number(parts[3]) === Number(element.textContent)) return parts[1] + '-' + parts[2].padStart(2,'0') + '-' + parts[3].padStart(2,'0');
      }
    };
    const readOnly = el => el.readOnly === true || el.matches('[aria-readonly=true]');
    const downloadRow = element => {
      if (!/^(?:下载|导出|download|export)/i.test(name(element))) return;
      for (let node = element.parentElement, i = 0; node && node !== document.body && i < 6; node = node.parentElement, i++) {
        const dates = node.innerText?.match(/\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}/g);
        if (dates) {
          if (node.querySelectorAll('button,[role=button],a[download]').length > 1) return;
          return dates.slice(0, 4);
        }
      }
    };
    const fingerprint = element => JSON.stringify([name(element), downloadRow(element), calendarDay(element), element.tagName, element.getAttribute('type'),
      element instanceof HTMLAnchorElement ? element.href : null, element.getAttribute('target'),
      element.getAttribute('formaction'), element.getAttribute('formmethod'), element.getAttribute('formtarget'),
      element.form?.action, element.form?.method, element.form?.target]);
    const preview = element => {
      if (!element || element === document.body || element === document.documentElement) return;
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      ${visibleTab && (input.action === 'verifyKey' || input.action === 'verify' && input.preview) ? cursorScript : ''}
    };
    if (input.action === 'verifyKey') {
      if (!safeKeyTarget(document.activeElement)) return false;
      preview(document.activeElement);
      return true;
    }
    if (input.action === 'authentication') {
      const body = (document.body?.innerText || '').slice(0, 10000);
      const signIn = /(?:扫码登录|扫码登陆|扫描二维码登录|登录已过期|登录已失效|请先登录|登录后继续|请完成(?:安全|人机|滑块)验证|请拖动滑块完成验证|sign in to continue|session has expired|verify (?:that )?you are human)/i;
      if (body.split(/\\n/).some(line => signIn.test(line.trim()) && line.length < 100)) return true;
      const controls = 'input[type=password],[autocomplete~="one-time-code" i],iframe[title*="captcha" i],iframe[title*="challenge" i],iframe[src*="/login" i],iframe[src*="passport." i],iframe[title*="登录"]';
      if ([...document.querySelectorAll(controls)].some(visible)) return true;
      if ([...document.querySelectorAll('input[autocomplete="one-time-code"],input[placeholder*="验证码"],[role=dialog] iframe[src*="captcha" i]')].some(visible)) return true;
      return body.length < 300 && /亲，请登录/.test(body) && /加载中/.test(body);
    }
    const path = element => {
      const parts = [];
      for (let node = element; node.parentElement; node = node.parentElement) {
        let index = 1;
        for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) index++;
        parts.unshift(':nth-child(' + index + ')');
      }
      return ':root > ' + parts.join(' > ');
    };
    if (input.action === 'verify' || input.action === 'matchesValue') {
      const entry = globalThis.__yuanjiPageRefs;
      const [element, label, detail] = entry?.generation === input.generation ? entry.nodes[input.index] || [] : [];
      if (unsafeTarget(element) || !element.isConnected || !visible(element) || fingerprint(element) !== label ||
        (detail && (!detail.node.contains(element) || disclosure(element)?.value !== detail.value)) ||
        element.matches(':disabled,[aria-disabled=true]') || (input.submit && protectedForm(element))) return null;
      if (input.downloadButton && (!element.matches('button,[role=button]') || element.closest('a[href],form') ||
          element.form || protectedForm(element))) return null;
      if (input.action === 'matchesValue') return element.value === input.value;
      if (input.writingText && readOnly(element)) return { readOnly: true };
      if (input.sequence && input.writingText) {
        if (!element.matches('input,textarea') || !['text','date','search','time','datetime-local','textarea','number'].includes(element.type) ||
            protectedForm(element) || element.matches('[autocomplete^="cc-" i]')) return null;
      } else if (input.sequence) {
        const caption = name(element);
        const dateControl = calendarDay(element) || element.matches('input') && /日期|时间|date|time/i.test(caption) && !protectedForm(element);
        const navigation = dateControl || element.matches('[role=tab],[role=menuitem],[role=option],[aria-haspopup=listbox]') ||
          /(?:^|[-_ ])(?:tab(?!le)|menu|nav|filter|pagination)/i.test(element.getAttribute('class') || '');
        const browsing = /^(?:查看(?:详情|完整信息)?|展开|筛选|查询|搜索|上一页|下一页|next|previous|filter|search|view details)$/i.test(caption);
        if ((!navigation && !browsing && !detail) || element.closest('a[href],[download],[contenteditable=true]') ||
            (!dateControl && (element.closest('form') || element.matches('input,textarea,select') || element.form)) ||
            (dateControl && (protectedForm(element) || element.closest('button')?.type === 'submit' && element.closest('button').form ||
              element.matches('td,[role=gridcell]') && element.querySelector('button,a,input,[role=button]') ||
              element.matches('input') && !['text','date','time','datetime-local'].includes(element.type) ||
              element.closest('[aria-disabled=true],[class*="disabled" i]'))) ||
            /提交|确认|删除|移除|保存|支付|付款|下单|发送|发布|授权|登录|退出|下载|导出|上传|购买|退款|submit|confirm|delete|remove|save|pay|send|publish|download|export|upload|logout|purchase/i.test(caption)) return null;
      }
      if (input.preview) preview(element);
      return path(element);
    }
    let detailText;
    const previous = globalThis.__yuanjiPageRefs;
    const detail = input.clicked && previous?.generation === input.clicked.generation && previous.nodes[input.clicked.index]?.[2];
    if (detail) {
      const read = () => {
        if (!detail.node.isConnected || !visible(detail.node) || detail.node.querySelector(protectedField)) return;
        const value = tidy(detail.node.innerText);
        if (value && value !== detail.value && !masked.test(value) && !/加载中|loading/i.test(value)) return value.slice(0, 320);
      };
      detailText = read();
      if (!detailText && detail.node.isConnected) await new Promise(resolve => {
        const finish = () => { observer.disconnect(); clearTimeout(timer); resolve(); };
        const observer = new MutationObserver(() => {
          detailText = read();
          if (detailText || !detail.node.isConnected) finish();
        });
        const timer = setTimeout(finish, 1000);
        observer.observe(detail.node, { childList: true, subtree: true, characterData: true, attributes: true });
      });
    }
    const nodes = [];
    if (input.action === 'snapshot') globalThis.__yuanjiPageRefs = { generation: input.generation, nodes };
    const interactive = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[contenteditable=true],[onclick],[tabindex]';
    const custom = '[class*="tab" i],[class*="menu" i],[class*="button" i],[class*="nav" i],[class*="btn" i]';
    const onscreen = [], other = [];
    for (const element of document.querySelectorAll(interactive + ',' + custom + ',' + eye + ',td[title],[role=gridcell],[data-date],[class*="day" i][title]')) {
      if (!element.matches(interactive) && !calendarDay(element)) {
        if (element.closest(interactive) || element.querySelector(interactive)) continue;
        if (!element.matches(eye) && (!/(?:^|[-_ ])(?:tab(?!le)|menu|button|nav|btn)/i.test(element.getAttribute('class')) ||
            !element.textContent.trim() || element.textContent.length > 80)) continue;
      }
      if (unsafeTarget(element) || !visible(element) || element.matches(':disabled,[aria-disabled=true]') ||
          element.querySelector(protectedField) || (element.matches(eye) && protectedForm(element))) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth) onscreen.push(element);
      else if (other.length < 180) other.push(element);
      if (onscreen.length >= 180) break;
    }
    for (const element of onscreen.concat(other).slice(0, 180)) nodes.push([element, fingerprint(element), disclosure(element)]);
    const controls = nodes.map(([element, , detail]) => ({
      downloadRowDates: downloadRow(element),
      role: element.getAttribute('role') || element.localName,
      label: calendarDay(element) || name(element) || (detail ? '查看完整信息' : ''), ...(detail ? { maskedContext: detail.value } : {}),
      ...(element.matches('input,textarea') ? { readOnly: readOnly(element), inputType: element.type } : {}),
      ...(element.matches('a[href]') ? { url: webUrl(element.href) } : {}),
    }));
    const text = document.body?.innerText || '';
    const limited = text.slice(0, 10000).split('\\n').some(line =>
      /^(?:(?:抱歉\\s*[,，]?\\s*)?由于访问频繁.{0,30}|访问过于频繁.{0,20}|(?:请求|操作)过于频繁.{0,20}|too many requests)[。.!！]?$/i.test(line.trim()));
    return { text: text.slice(0, 12000), controls, limited, ...(detail ? { detailText: detailText || null } : {}) };
  })()`
}
