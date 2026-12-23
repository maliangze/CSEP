import type { BrowserPageAction } from '../domain/browser-workspace'
import { cursorScript } from './browser-workspace-cursor'
import { paginationScript, readTableScript } from './browser-workspace-table'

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
      '[autocomplete~="new-password" i],[autocomplete*="cc-" i]';
    const protectedForm = element => {
      const form = element?.form || element?.closest('form');
      return !!form && [...form.elements].some(control => control.matches(protectedField));
    };
    const unsafeTarget = element => !element || element.closest(protectedField) || element.closest('label')?.control?.matches(protectedField) ||
      element.matches('iframe,frame,object,embed') || (element.matches('button,input') &&
        ['submit','image'].includes(element.type) && protectedForm(element));
    const highRisk = element => {
      const target = element?.closest('button,a,[role=button],input,summary,[role=menuitem]') || element;
      if (!target) return false;
      const risk = value => {
        const label = tidy(value);
        if (/^(?:微信支付|货到付款|WeChat Pay)(?:\\s*[(（]\\d+[)）])?$/i.test(label)) return false;
        const text = label.replace(/(?:待|未|已)(?:支付|付款)|已删除|(?:支付|付款)(?:明细|记录|历史|日志|报表|状态|方式|渠道|时间|金额|详情|流水|凭证|订单查询)|payment (?:history|report|records|details|status|method)/ig,'');
        return /删除|移除|清空回收站|付款|支付(?!宝)|扣款|\\b(?:pay|delete|remove|make payment|confirm payment)\\b/i.test(text);
      };
      const labels = [name(target),target.getAttribute('title'),target.matches('input') ?
        (target.matches('[type=submit],[type=button]') ? target.value : '') : target.innerText];
      if (labels.some(risk)) return true;
      if (target.matches('a[href]') && /\\/(?:delete|remove|pay)(?:\\/|$)/i.test(target.pathname)) return true;
      if (/^(?:确认|确定|继续|是|ok|yes|confirm|continue|提交|submit)$/i.test(name(target))) {
        const dialog = target.closest('dialog,[role=dialog],[role=alertdialog],[aria-modal=true],[class*="modal" i]');
        if (dialog && risk(dialog.innerText.replace(/(?:请勿|不要|禁止)\\s*删除/g,''))) return true;
      }
      return false;
    };
    const safeKeyTarget = element => !unsafeTarget(element) &&
      (!(input.key === 'Enter' || input.key === ' ') || !protectedForm(element) && !highRisk(element) &&
        !highRisk(element.form?.querySelector('button:not([type]),[type=submit]')));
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
    const weekTable = table => {
      const week = [...(table.rows?.[0]?.cells || [])].map(cell => tidy(cell.textContent));
      return week.length === 7 && week.every(day =>
        /^(?:(?:周|星期)?[一二三四五六日天]|Sun|Mon|Tue|Wed|Thu|Fri|Sat)$/i.test(day));
    };
    let monthGroups = new WeakMap();
    const monthGroup = table => {
      if (!table) return;
      if (monthGroups.has(table)) return monthGroups.get(table);
      const weekdays = weekTable(table);
      let title;
      if (weekdays || table.closest(calendar + ',[role=grid]')) {
        for (let node = table, i=0; node && node!==document.body && i<6; node=node.parentElement,i++) {
          const header = node.previousElementSibling;
          const heading = node.querySelector(':scope > :is(header,[role=heading],[class*="header" i],[class*="heading" i])');
          const source = [node.getAttribute('aria-label'), node===table && table.caption?.innerText,
            ...[heading,header].map(el => el && !el.querySelector('table,[role=grid]') && visible(el) && el.innerText)];
          const month = source.map(text => tidy(text).match(/(?:\\d{4}\\s*年\\s*)?(?:1[0-2]|0?[1-9])\\s*月|\\d{4}[-/](?:1[0-2]|0?[1-9])(?![-/\\d])|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\b(?:\\s+\\d{4})?/ig)).find(Boolean);
          const tables = node === table ? [table] : [...node.querySelectorAll('table')].filter(t => visible(t) && weekTable(t));
          if (month?.length === 1 && tables.length <= 1) { title = month[0]; break; }
          if (tables.length > 1 && month?.length === tables.length) {
            if (month?.length === tables.length && tables.includes(table)) title = month[tables.indexOf(table)];
            break;
          }
          if (node.matches(overlay) || node.parentElement === document.body) break;
        }
      }
      const group = title || (weekdays ? '' : undefined);
      monthGroups.set(table, group);
      return group;
    };
    // Only infer a month from a full, contiguous grid. Adjacent-month padding is not selectable by day number.
    let grids = new WeakMap();
    const gridDay = element => {
      const cell = element.closest('td');
      const table = cell?.closest('table');
      if (!table || !/^\\d{1,2}$/.test(tidy(element.textContent))) return;
      if (!grids.has(table)) {
        const title = monthGroup(table);
        const match = title?.match(/^(?:(\\d{4})\\s*[-/年]\\s*)?(\\d{1,2})\\s*月?$/);
        let grid;
        if (match && weekTable(table)) {
          const cells = [...table.rows].slice(1).flatMap(r=>[...r.cells]);
          const first = cells.findIndex(c=>Number(c.textContent)===1);
          let length = 0;
          while (first>=0 && Number(cells[first+length]?.textContent)===length+1) length++;
          if (first>=0 && first<7 && length>=28 && length<=31) {
            let year = match[1];
            for (let node=table.parentElement,i=0; !year && node && node!==document.body && i<5; node=node.parentElement,i++) {
              const years = [...node.querySelectorAll('input')].filter(visible).map(safeValue).filter(v=>/^\\d{4}年$/.test(v));
              if (years.length) {
                const tables = [...node.querySelectorAll('table')].filter(t=>visible(t) && weekTable(t));
                if (years.length===tables.length) year = years[tables.indexOf(table)]?.slice(0,4);
                break;
              }
              if (node.matches(overlay)) break;
            }
            const weekStartsSunday = /日|天|sun/i.test(table.rows[0].cells[0].textContent);
            const offset = year && (new Date(Date.UTC(+year,+match[2]-1,1)).getUTCDay()+(weekStartsSunday?0:6))%7;
            if (!year || (offset===first && new Date(Date.UTC(+year,+match[2],0)).getUTCDate()===length)) {
              grid = { cells, first, length, year, month: match[2].padStart(2,'0') };
            }
          }
        }
        grids.set(table,grid);
      }
      const grid = grids.get(table);
      if (!grid) return;
      const day = grid.cells.indexOf(cell)-grid.first+1;
      if (day<1 || day>grid.length || day!==Number(element.textContent)) return false;
      return grid.year ? grid.year+'-'+grid.month+'-'+String(day).padStart(2,'0') : true;
    };
    const calendarDay = element => {
      if (!/^\\d{1,2}$/.test(tidy(element.textContent))) return;
      if (!element.matches('td,[role=date-cell],[role=gridcell],button,[data-date],[class*="day" i]')) {
        const cell = element.closest('td');
        if (!cell || getComputedStyle(element).cursor!=='pointer' || getComputedStyle(cell).cursor==='pointer' ||
            tidy(cell.textContent)!==tidy(element.textContent)) return;
        return calendarDay(cell);
      }
      for (const attr of ['data-date','title','aria-label']) {
        const parts = /^(\\d{4})[-/年](\\d{1,2})[-/月](\\d{1,2})日?$/.exec(tidy(element.getAttribute(attr)));
        if (parts && Number(parts[3]) === Number(element.textContent) &&
            (element.closest(calendar + ',[role=grid]') || monthGroup(element.closest('table')) !== undefined || element.matches('td'))) {
          return parts[1] + '-' + parts[2].padStart(2,'0') + '-' + parts[3].padStart(2,'0');
        }
      }
      const inferred = gridDay(element);
      if (typeof inferred==='string' && datePart(inferred)) return inferred;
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
    const overlay = 'dialog[open],[role=dialog],[aria-modal=true],[role=listbox],[role=menu],[popover]:popover-open';
    const owner = 'button,a[href],select,textarea,summary,[role=button],[role=option],[role=tab],[role=menuitem],[role=treeitem],[role=gridcell],[role=checkbox],[role=radio],[role=switch],[role=link],[role=combobox],[role=spinbutton]';
    const disabled = ':disabled,[aria-disabled=true],[inert],[disabled],.disabled,.is-disabled,[class$="-disabled"],[class*="-disabled "]';
    const forbiddenChild = 'iframe,frame,object,embed,label,input,textarea,select,[contenteditable]';
    const groupOf = el => {
      const row = el.closest('tr,[role=row]');
      const month = row && monthGroup(row.closest('table'));
      if (month) return month;
      if (row && month === undefined && !row.closest('[role=grid],' + calendar)) {
        const cell = row.querySelector('th,td,[role=rowheader],[role=cell]');
        if (cell && visible(cell) && !cell.contains(el) && !cell.querySelector(protectedField)) return tidy(cell.innerText).slice(0,64) || undefined;
      }
      for (let node=el.parentElement, i=0; node && node!==document.body && i<6; node=node.parentElement,i++) {
        const label = node.getAttribute('aria-label') || node.querySelector(':scope > :is(h1,h2,h3,h4,legend,caption,[role=heading])')?.innerText;
        if (tidy(label)) return tidy(label).slice(0,64);
        if (node.matches(overlay)) break;
      }
    };
    const datePart = text => {
      const m = /^(\\d{4})[-/年](\\d{1,2})[-/月](\\d{1,2})日?(?:[ T](?:[01]?\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?)?$/.exec(text);
      if (!m) return false;
      const date = new Date(Date.UTC(+m[1], +m[2]-1, +m[3]));
      return date.getUTCFullYear() === +m[1] && date.getUTCMonth() === +m[2]-1 && date.getUTCDate() === +m[3];
    };
    const timePart = text => /^(?:[01]?\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?$/.test(text);
    const safeValue = el => {
      if (!el.matches('input') || protectedForm(el) || el.matches(protectedField) ||
          !['date','month','time','datetime-local','text','search'].includes(el.type) ||
          /密码|验证码|卡号|口令|支付|手机|身份证|password|pin\\b|otp|token|secret|credit|cvv|captcha/i.test([el.id,el.name,name(el),el.placeholder,el.autocomplete].join(' '))) return;
      const value = el.value.trim();
      if (!value || value.length > 64) return;
      if (datePart(value) || timePart(value) || /^(?:\\d{4}年|\\d{1,2}[月日]|\\d{4}[-/年](?:0?[1-9]|1[0-2])月?)$/.test(value)) return value;
      const range = value.match(/^(.+?)\\s*-\\s*(\\d{4}[-/年].+)$/);
      if (range && datePart(range[1]) && datePart(range[2])) return value;
      const parts = value.split(/\\s*(?:~|～|至|to|–|—|\\s+-\\s+)\\s*/i);
      if (parts.length === 2 && (parts.every(datePart) || parts.every(timePart))) return value;
    };
    const stateOf = el => {
      const flag = el.getAttribute('aria-selected') ?? el.getAttribute('aria-checked') ?? el.getAttribute('aria-pressed');
      return {
        selected: flag != null ? flag === 'true' : el.matches('input:is([type=checkbox],[type=radio])') ? el.checked :
          el.matches('.selected,.is-selected') || undefined,
        active: el.matches('.active,.is-active,[aria-current]:not([aria-current=false])') || undefined,
        expanded: el.hasAttribute('aria-expanded') ? el.getAttribute('aria-expanded') === 'true' : undefined,
        popup: el.matches('[aria-haspopup]:not([aria-haspopup=false]),[aria-controls],[popovertarget]') || undefined,
        value: safeValue(el), group: groupOf(el),
      };
    };
    const fingerprint = element => JSON.stringify([name(element), groupOf(element), downloadRow(element), calendarDay(element), element.tagName, element.getAttribute('type'),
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
      if (input.requireContent && (!body.trim() || /^(?:加载中|loading)[.。…]*$/i.test(body.trim()))) return true;
      const lines = body.split(/\\n/).map(line => line.trim()).filter(Boolean);
      if (input.requireContent) {
        const qrLogin = /(?:扫码登[录陆]|扫描二维码登[录陆]|请.{0,16}扫码验证|二维码已失效|^(?:手机)?(?:短信)?验证码登[录陆]$|^(?:账号|密码|账密|账号密码)登[录陆]$|scan (?:the )?qr code to sign in)/i;
        if (lines.some(line => line.length < 80 && qrLogin.test(line))) return true;
        const scanPrompt = /请使用.{0,20}扫一扫/i;
        const promoQr = /关注|公众号|订阅|下载|客户端|小程序|客服|联系|咨询|加群|福利|优惠|商城|分享|转发|反馈|投诉|\\bapp\\b/i;
        if (lines.some(line => line.length < 60 && scanPrompt.test(line) && !promoQr.test(line))) {
          const candidates = [...document.querySelectorAll('div,p,span,section,article,aside,header,dialog,[role=dialog],[aria-modal=true]')];
          const activeQr = candidates.some(el => {
            if (!visible(el) || el.closest('footer,nav')) return false;
            const text = tidy(el.innerText);
            return text.length > 0 && text.length < 120 && scanPrompt.test(text) && !promoQr.test(text);
          });
          if (activeQr) return true;
        }
      }
      const signIn = /(?:扫码登录|扫码登陆|扫描二维码登录|登录已过期|登录已失效|请(?:先|重新)登录|^(?:您的?)?登录(?:状态)?异常(?:$|[，,。！!：:\\s])|登录后继续|^(?:您|当前)?(?:尚未|未)登录(?:$|[，,。！!\\s])|请完成(?:安全|人机|滑块)验证|请拖动滑块完成验证|sign in to continue|session has expired|verify (?:that )?you are human)/i;
      if (lines.some(line => line.length < 100 && signIn.test(line))) return true;
      const controls = 'input[type=password],[autocomplete~="one-time-code" i],iframe[title*="captcha" i],iframe[title*="challenge" i],iframe[src*="/login" i],iframe[src*="passport." i],iframe[title*="登录"]';
      if ([...document.querySelectorAll(controls)].some(visible)) return true;
      if ([...document.querySelectorAll('input[autocomplete="one-time-code"],input[placeholder*="验证码"],[role=dialog] iframe[src*="captcha" i]')].some(visible)) return true;
      return body.length < 300 && /亲，请登录/.test(body) && /加载中/.test(body);
    }
    const waitUntil = (matches, timeout, incremental = false) => {
      if (matches()) return true;
      return new Promise(resolve => {
        let frame;
        const changes = new Map();
        const finish = found => {
          observer.disconnect();
          clearTimeout(frame);
          clearTimeout(timer);
          resolve(found);
        };
        const observer = new MutationObserver(records => {
          if (incremental) for (const record of records) {
            const el = record.target.nodeType === 1 ? record.target : record.target.parentElement;
            if (record.type === 'attributes') changes.set(el, true);
            else {
              for (const child of record.addedNodes) if (child.nodeType === 1) changes.set(child, true);
              for (let parent=el,i=0; parent && parent!==document.body && i<4; parent=parent.parentElement,i++) {
                if (!changes.has(parent) && (parent.childElementCount < 8 || parent.matches(owner))) changes.set(parent, false);
              }
            }
          }
          if (frame !== undefined) return;
          frame = setTimeout(() => {
            frame = undefined;
            if (matches(incremental ? changes : undefined)) finish(true);
            changes.clear();
          }, 24);
        });
        const timer = setTimeout(() => finish(!!matches()), timeout);
        observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
      });
    };
    if (input.action === 'waitForText') return waitUntil(() => document.body?.innerText.includes(input.text), 4000);
    ${paginationScript}
    const path = element => {
      const parts = [];
      for (let node = element; node.parentElement; node = node.parentElement) {
        let index = 1;
        for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) index++;
        parts.unshift(':nth-child(' + index + ')');
      }
      return ':root > ' + parts.join(' > ');
    };
    ${input.action === 'readTable' ? '{' + readTableScript + '}' : ''}
    if (input.action === 'marks') {
      const refs = globalThis.__yuanjiPageRefs;
      if (refs?.generation !== input.generation) return [];
      return refs.nodes.flatMap(([el, key], index) => {
        if (!el.isConnected || !visible(el) || unsafeTarget(el) || protectedForm(el) || el.querySelector(protectedField) ||
            el.closest('input,textarea,select,[contenteditable],[role=textbox],iframe,object,embed') || fingerprint(el)!==key) return [];
        const r = el.getBoundingClientRect(), x = Math.round(r.left+r.width/2), y = Math.round(r.top+r.height/2);
        const hit = document.elementFromPoint(x,y);
        if (!hit || !el.contains(hit) || unsafeTarget(hit) || protectedForm(hit)) return [];
        return [{index,x,y,left:Math.round(r.left),top:Math.round(r.top)}];
      });
    }
    if (input.action === 'verify' || input.action === 'matchesValue') {
      const entry = globalThis.__yuanjiPageRefs;
      const [element, label, detail] = entry?.generation === input.generation ? entry.nodes[input.index] || [] : [];
      if (unsafeTarget(element) || !element.isConnected || !visible(element) || fingerprint(element) !== label ||
        (detail && (!detail.node.contains(element) || disclosure(element)?.value !== detail.value)) ||
        element.closest(disabled) || (!element.matches(owner + ',input') &&
          (element.querySelector(forbiddenChild) || protectedForm(element))) ||
        element.querySelector(protectedField) || (input.submit && protectedForm(element))) return null;
      if (input.action==='verify' && (!input.writingText || input.submit) &&
          (highRisk(element) || input.submit && highRisk(element.form?.querySelector('button:not([type]),[type=submit]')))) return { highRisk: true };
      if (input.downloadButton) {
        const anchor = element.closest('a[href]');
        if (!element.matches('button,[role=button],[role=menuitem],a,span,div,li') || protectedForm(element) ||
            anchor && !/^javascript:\\s*void\\s*\\(\\s*0\\s*\\)\\s*;?$/i.test(anchor.getAttribute('href').trim())) return null;
      }
      if (input.downloadButton !== undefined) {
        const caption = name(element);
        if (!input.downloadButton && !element.hasAttribute('download') &&
            !/下载|导出|download|export/i.test(caption) &&
            !/\\.(?:xlsx?|csv|tsv|pdf|zip|txt|json|docx?|pptx?|png|jpe?g|webp)$/i.test(element.pathname)) return null;
      }
      if (input.action === 'matchesValue') return element.value === input.value;
      if (input.writingText && readOnly(element)) return { readOnly: true };
      if (input.sequence && input.writingText) {
        if (!element.matches('input,textarea') || !['text','date','search','time','datetime-local','textarea','number'].includes(element.type) ||
            protectedForm(element) || element.matches('[autocomplete^="cc-" i]')) return null;
      } else if (input.sequence) {
        if (protectedForm(element) || pageDisabled(element) ||
            element.matches('td,[role=gridcell]') && element.querySelector('button,a,input,[role=button]') ||
            pageNumber(element) && !pagerOf(element) && !calendarDay(element) && !gridDay(element) ||
            element.matches('a[href]') && !webUrl(element.href)) return { disallowed: true };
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
    if (!detail && input.waitForChange && previous) {
      const search = input.waitForChange === 'search';
      await waitUntil(() => {
        const text = document.body?.innerText.slice(0, 12000);
        if (!text || text === previous.text) return false;
        return !search || !/(?:^|\\n)\\s*(?:no results found|searching\\b|loading\\b|暂无结果|正在搜索|未找到结果|加载中)/i.test(text);
      }, search ? 900 : 300);
    }
    if (input.clicked && !detail && loading()) await waitUntil(() => !loading(), 900);
    const nodes = [];
    const interactive = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[contenteditable=true],[onclick],[tabindex]';
    const custom = '[class*="tab" i],[class*="menu" i],[class*="button" i],[class*="nav" i],[class*="btn" i]';
    const semantic = interactive + ',' + eye + ',[role=date-cell],[role=gridcell],[role=combobox],[role=treeitem],[role=spinbutton]';
    const candidates = semantic + ',' + custom + ',div,span,li,tr,td,i,svg,canvas[aria-label],canvas[title],label,[data-date],[class*="day" i][title]';
    const isOwner = el => el.matches(owner) || !!calendarDay(el);
    const independentItem = el => {
      const parent = el.parentElement;
      if (!parent || el.matches('svg,i,canvas,td') || parent.matches('tr,td,[role=row]')) return false;
      if (el.style.cursor === 'pointer' || el.matches('[aria-selected],[aria-pressed],[aria-current],[data-value]')) return true;
      // A text-only strip of peer items can be delegated to one pointer container.
      return parent.childElementCount >= 2 && parent.childElementCount <= 32 &&
        (parent.matches('nav,[role=tablist],[role=menu],ul,ol') ||
          !parent.matches('a,button,[onclick],[tabindex],[class*="card" i]') &&
          [...parent.children].every(child => child.localName === el.localName && !child.childElementCount &&
            child.matches('span,li') && tidy(child.textContent).length > 0 && child.textContent.length <= 32));
    };
    const labelOf = element => calendarDay(element) || name(element) || (disclosure(element) ? '查看完整信息' : '');
    const roleOf = element => element.getAttribute('role') || element.localName;
    const eligible = element => {
      if (element.closest('td') && gridDay(element) === false) return false;
      const pointer = getComputedStyle(element).cursor === 'pointer';
      if (!pointer && !element.matches(semantic + ',' + custom + ',td[title],[data-date],[class*="day" i][title]')) return false;
      if (!element.matches(semantic) && !calendarDay(element)) {
        const parent = element.parentElement;
        if (pointer && parent && getComputedStyle(parent).cursor === 'pointer' && !independentItem(element)) return false;
        if (parent?.closest(owner + ',label,[contenteditable]') || calendarDay(element.closest('td') || element)) return false;
        if (!pointer && (!/(?:^|[-_ ])(?:tab(?!le)|menu|button|nav|btn)/i.test(element.getAttribute('class')) ||
            !element.textContent.trim() || element.textContent.length > 80)) return false;
        if (protectedForm(element) || element.closest('iframe,object,embed,[contenteditable],label') ||
            element.querySelector(forbiddenChild)) return false;
      }
      if (unsafeTarget(element) || !visible(element) || element.closest(disabled) ||
          element.querySelector(protectedField) || (element.matches(eye) && protectedForm(element))) return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 ? rect : false;
    };
    const target = input.nextControl;
    if (target) {
      const selector = target.writing ? 'input:not([type=hidden]),textarea' : candidates;
      const matches = new Set();
      const needle = target.label.replace(/\\s+/g,'');
      const consider = el => {
        if (target.role && roleOf(el) !== target.role) return false;
        if (!el.matches('input,textarea,select,[aria-label],[alt],[title],[data-date],label,td,[role=date-cell],' + eye) &&
            !(el.closest('td') && calendarDay(el)) &&
            target.label !== '查看完整信息' && !el.textContent.replace(/\\s+/g,'').includes(needle)) return false;
        if (labelOf(el) !== target.label || !eligible(el) || target.group && groupOf(el) !== target.group ||
            target.maskedContext && disclosure(el)?.value !== target.maskedContext) return false;
        matches.add(el);
        return matches.size >= (target.occurrence || 1);
      };
      await waitUntil((roots = new Map([[document,true]])) => {
        monthGroups = new WeakMap();
        grids = new WeakMap();
        for (const el of matches) if (!el.isConnected || !visible(el) || labelOf(el) !== target.label ||
          target.group && groupOf(el) !== target.group) matches.delete(el);
        for (const [root,subtree] of roots) {
          if (!root?.isConnected) continue;
          if (root.nodeType === 1 && root.matches(selector) && consider(root)) return true;
          if (subtree) for (const el of root.querySelectorAll(selector)) if (consider(el)) return true;
        }
        return false;
      }, 2200, true);
    }
    // Visibility can change without another mutation during an opacity transition.
    if (input.clicked && !detail) {
      const findAnimations = () => document.getAnimations().filter(a => a.playState === 'running' && a.effect?.target &&
        (a.effect.target.matches(overlay) || !previous?.seen?.has(a.effect.target) &&
          (a.effect.target.matches(candidates) || a.effect.target.querySelector(semantic))) &&
        Number(a.effect?.getComputedTiming().endTime) <= 1000 &&
        a.effect.getKeyframes().some(frame => 'opacity' in frame || 'transform' in frame));
      let animations = findAnimations();
      if (!animations.length && input.waitForChange) {
        const hiddenFresh = [...document.querySelectorAll('div,section,ul,nav,' + overlay)].some(el =>
          !previous?.seen?.has(el) && getComputedStyle(el).opacity === '0' &&
          (el.matches(overlay) || ['fixed', 'absolute'].includes(getComputedStyle(el).position)) &&
          (el.matches(candidates) || el.querySelector(semantic)));
        if (hiddenFresh) {
          await Promise.race([new Promise(r => requestAnimationFrame(r)), new Promise(r => setTimeout(r, 32))]);
          animations = findAnimations();
        }
      }
      if (animations.length) {
        const maxEnd = Math.max(...animations.map(a => Number(a.effect?.getComputedTiming().endTime) || 0));
        const budget = Math.min(900, Math.max(550, Math.ceil(maxEnd) + 350));
        await Promise.race([Promise.allSettled(animations.map(a => a.finished)), new Promise(r => setTimeout(r, budget))]);
        const stillHidden = () => animations.filter(a => a.playState === 'running' && a.effect?.target?.isConnected &&
          Number(getComputedStyle(a.effect.target).opacity) === 0);
        for (let i = 0; i < 10 && stillHidden().length; i++) await new Promise(r => setTimeout(r, 25));
        for (const a of stillHidden()) {
          const frames = a.effect?.getKeyframes?.() || [];
          const last = frames[frames.length - 1];
          if (last && 'opacity' in last && Number(last.opacity) > 0) {
            try { a.finish(); } catch {}
          }
        }
      }
    }
    monthGroups = new WeakMap();
    grids = new WeakMap();
    const layers = new WeakMap();
    const layer = el => {
      if (!el || el === document.body) return 0;
      if (layers.has(el)) return layers.get(el);
      const style = getComputedStyle(el);
      const level = Math.max(layer(el.parentElement), el.matches(overlay) ? 100000 :
        ['fixed','absolute'].includes(style.position) && Number(style.zIndex)>=10 ? Math.min(99999,Number(style.zIndex)) : 0);
      layers.set(el,level);
      return level;
    };
    const seen = new WeakSet(), parents = new WeakSet(), ranked = [], dateValues = new WeakMap();
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT, el => {
      if (el.matches('script,style,noscript,template,head,[inert]') ||
          el.childElementCount && getComputedStyle(el).display === 'none') return NodeFilter.FILTER_REJECT;
      return el.matches(candidates) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    });
    for (let el = walker.nextNode(); el; el = walker.nextNode()) {
      const r = eligible(el);
      if (!r) continue;
      seen.add(el);
      for (let p=el.parentElement;p && !parents.has(p);p=p.parentElement) parents.add(p);
      const inView = r.bottom>0 && r.right>0 && r.top<innerHeight && r.left<innerWidth;
      const fresh = previous?.seen && !previous.seen.has(el);
      const level = layer(el);
      const value = el.localName === 'input' && safeValue(el);
      if (value) dateValues.set(el,value);
      const updated = !!(value && previous?.seen?.has(el) && previous.dateValues?.get(el) !== value);
      const pager = el.matches(pageButton) && !!pagerOf(el);
      ranked.push({el, level, fresh, inView, updated, pager});
    }
    // Keep a popup together even when its footer lies outside the narrow viewport.
    ranked.sort((a,b)=>Number(b.updated)-Number(a.updated) || b.level-a.level ||
      Number(b.pager)-Number(a.pager) || Number(b.inView)-Number(a.inView) || Number(b.fresh)-Number(a.fresh));
    let inlineLimit = 60;
    for (const {el,level,fresh} of ranked) {
      if (parents.has(el) && (!isOwner(el) || calendarDay(el))) continue;
      nodes.push([el, fingerprint(el), disclosure(el)]);
      if (level || fresh) inlineLimit = Math.max(inlineLimit,Math.min(120,nodes.length));
      if (nodes.length === 180) break;
    }
    const identities = previous?.identities || new WeakMap();
    let serial = previous?.serial || 0;
    for (const [el,key] of nodes) {
      if (identities.get(el)?.key !== key) identities.set(el,{key,id:++serial});
    }
    const controls = nodes.map(([element, , detail]) => ({
      nodeId: identities.get(element).id,
      downloadRowDates: downloadRow(element),
      role: roleOf(element), ...stateOf(element),
      label: calendarDay(element) || name(element) || (detail ? '查看完整信息' : ''), ...(detail ? { maskedContext: detail.value } : {}),
      ...(element.matches('input,textarea') ? { readOnly: readOnly(element), inputType: element.type } : {}),
      ...(element.matches('a[href]') ? { url: webUrl(element.href) } : {}),
    }));
    const text = document.body?.innerText || '';
    const body = text.slice(0, 12000);
    const oldLines = previous && new Set(previous.text.split('\\n'));
    const delta = oldLines && body.split('\\n').filter(line => line.trim() && !oldLines.has(line)).join('\\n');
    const changedText = delta && !body.slice(0, 3200).includes(delta) ? delta.slice(0, 1600) : undefined;
    if (input.action === 'snapshot') globalThis.__yuanjiPageRefs = { generation: input.generation, nodes, text: body, seen, identities, serial, dateValues };
    const limited = text.slice(0, 10000).split('\\n').some(line =>
      /^(?:(?:抱歉\\s*[,，]?\\s*)?由于访问频繁.{0,30}|访问过于频繁.{0,20}|(?:请求|操作)过于频繁.{0,20}|too many requests)[。.!！]?$/i.test(line.trim()));
    return { text: body, changedText, controls, inlineLimit, limited, ...(detail ? { detailText: detailText || null } : {}) };
  })()`
}
