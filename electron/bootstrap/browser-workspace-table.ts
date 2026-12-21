// Fixed helpers for the isolated page world. Model selectors can only narrow the read scope.
export const paginationScript = String.raw`
    const loading = () => /(?:^|\n)\s*(?:加载中|正在加载|loading\b)[.…。\s]*(?:\n|$)/i.test(document.body?.innerText) ||
      [...document.querySelectorAll('[aria-busy=true]')].some(visible);
    const rangeText = /(?:第\s*)?(\d[\d,]*)\s*[-–至]\s*(\d[\d,]*)\s*(?:条\s*[,，]?\s*共|of)\s*(\d[\d,]*)(?:\s*条|\b)/i;
    const pageNumber = el => /^[1-9]\d{0,4}$/.test(name(el)) ? Number(name(el)) : undefined;
    const nextPage = el => /^(?:下一页|next(?: page)?|go to next page|[>›→])$/i.test(name(el));
    const pageDisabled = el => el.closest(disabled) || getComputedStyle(el).pointerEvents==='none' ||
      getComputedStyle(el).cursor==='not-allowed';
    const pageButton = 'button,[role=button],li';
    const pagerOf = el => {
      if (!el.matches(pageButton) || el.closest(calendar + ',table,[role=grid],form,a[href],[contenteditable],label') ||
          el.form || el.querySelector(forbiddenChild + ',a[href],button,[role=button]') || (!pageNumber(el) && !nextPage(el)) ||
          /删除|提交|支付|下载|导出|delete|submit|pay|download|export/i.test(el.innerText)) return;
      for (let root=el.parentElement,i=0; root && root!==document.body && i<5; root=root.parentElement,i++) {
        if (root.querySelector('table,[role=grid]') || root.innerText.length>400) return;
        if (/(?:^|[ _-])(?:pagination|pager)(?:$|[ _-])/i.test(root.className) ||
            /分页|pagination|page navigation/i.test(root.getAttribute('aria-label'))) return root;
        // A utility-class pager with a visible row range and peer page numbers.
        if (rangeText.test(root.innerText) &&
            [...root.querySelectorAll('button,[role=button]')].filter(b=>visible(b) && pageNumber(b)).length>=2) return root;
      }
    };
`

export const readTableScript = String.raw`
    const refs = globalThis.__yuanjiPageRefs;
    if (refs?.generation !== input.generation) return { refresh: true };
    if (loading()) return null;
    const tableSelector = 'table,[role=table],[role=grid]';
    const tables = [...document.querySelectorAll(input.table)].filter(t=>t.matches(tableSelector) && visible(t));
    if (!tables.length || tables.length>2 || tables.some(t=>t.querySelector(tableSelector+','+protectedField) ||
        protectedForm(t) || weekTable(t))) return null;
    if (tables.length===2) {
      const wrapper = tables[0].closest('.el-table,.ant-table,.ant-table-wrapper,[role=table],[role=grid]');
      if (!wrapper || !wrapper.contains(tables[1]) || tables[0].querySelector('td') ||
          !tables[0].querySelector('thead th') || tables[1].querySelector('thead') || !tables[1].querySelector('tbody td')) return null;
    }
    const rows = [], headers = [];
    let size = 0;
    for (const table of tables) for (const row of table.rows || table.querySelectorAll('[role=row]')) {
      if (!visible(row) || row.closest('tfoot,[aria-hidden=true]') || row.getBoundingClientRect().height===0) continue;
      const cells = [...(row.cells || row.querySelectorAll('[role=cell],[role=gridcell],[role=columnheader],[role=rowheader]'))].filter(visible);
      if (!cells.length || cells.length>64 || cells.some(c=>(c.colSpan??1)!==1 || (c.rowSpan??1)!==1 ||
          c.matches('[aria-colspan]:not([aria-colspan="1"]),[aria-rowspan]:not([aria-rowspan="1"])'))) return null;
      const values = cells.map(c=>c.innerText.trim());
      size += values.reduce((n,v)=>n+v.length,0);
      if (size>500000 || rows.length>=500 || values.some(v=>v.length>8192)) return null;
      if (row.closest('thead') || cells.every(c=>c.matches('th,[role=columnheader]'))) {
        if (headers.length) return null;
        headers.push(...values);
      } else rows.push(values);
    }
    const buttons = [...document.querySelectorAll(pageButton)].filter(el=>
      (!input.pager || el.closest(input.pager)) && pagerOf(el) && visible(el)).map(el=>({el}));
    const roots = new Set(buttons.map(({el})=>pagerOf(el)));
    if (roots.size>1) return null;
    const [root] = roots;
    const range = (root?.innerText || '').match(rangeText);
    const active = root && [...root.querySelectorAll('[aria-current=page],.active,.is-active,.ant-pagination-item-active')]
      .filter(visible).map(pageNumber).filter(Boolean);
    const enabled = buttons.filter(({el})=>!pageDisabled(el));
    const candidates = enabled.filter(({el})=>pageNumber(el)===input.page+1);
    const targets = candidates.length ? candidates : enabled.filter(({el})=>nextPage(el));
    if (targets.length>1) return null;
    const target = targets.length===1 && targets[0];
    const next = target ? refs.nodes.findIndex(([el,key])=>el===target.el && fingerprint(el)===key) : undefined;
    if (next===-1) return { refresh: true };
    const view = { headers, rows, range: range?.slice(1).map(n=>Number(n.replaceAll(',',''))),
      current: active?.length===1 ? active[0] : undefined, next };
    if (!input.prepareNext || !target) return view;
    const el = target.el;
    if (unsafeTarget(el) || highRisk(el) || protectedForm(el) || el.querySelector(protectedField) ||
        el.closest('[download],[formaction],[form],a,summary') || el.parentElement.closest('button,[role=button]') ||
        /发送|提交|确认|付款|删除|支付|下载|导出|send|submit|confirm|delete|pay|download|export/i.test(
          [el.innerText,el.title,el.getAttribute('aria-label')].join(' '))) return { blocked: true };
    el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
    if (!r.width || !r.height || !hit || !el.contains(hit)) return { obscured: true };
    return { ...view, path: path(el) };
`
