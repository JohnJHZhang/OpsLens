/**
 * 清理页面的渲染与交互。
 *
 * 职责边界：
 *   - 只管「展示扫描结果 + 收集用户选择 + 发起清理」
 *   - 不做任何文件删除判断，安全策略全部在 cleaner.js
 *   - 不信任任何返回数据，字段缺失一律降级显示，不让界面崩
 *
 * 状态机（每个模块独立）：
 *   idle → scanning → ready → executing → done
 */
(function (global) {
  'use strict';

  const api = global.opslens;
  const t = (k, v) => (global.I18N ? global.I18N.t(k, v) : k);

  /**
   * 后端返回的说明文字翻译。
   * 后端 reason 是中文自然语言（部分还带数字拼接），无法在运行时用字典精确命中，
   * 因此交给 BackendText 做「整句 + 模板」映射；未命中时原样显示中文。
   */
  function bt(text) {
    if (!text) return text;
    const lang = global.I18N ? global.I18N.getLang() : 'zh-CN';
    return global.BackendText ? global.BackendText.translate(text, lang) : text;
  }

  const MODULES = {
    junk: { scan: 'scanJunk', multi: false, depth: true },
    bigFiles: { scan: 'scanBigFiles', multi: false, minSize: true },
    leftovers: { scan: 'scanLeftovers', multi: false },
    aiTools: { scan: 'scanAiTools', multi: true },
    aiModels: { scan: 'scanAiModels', multi: true },
    social: { scan: 'scanSocial', multi: true },
    slimming: { scan: 'scanSlimming', multi: false },
    drivers: { scan: 'scanOldDrivers', multi: false },
    registry: { scan: 'scanRegistry', multi: false },
    runtimes: { scan: 'scanRuntimes', multi: false, special: 'runtimes' }
  };

  const state = {
    mod: 'junk',
    depth: 'quick',
    minSize: 200 * 1024 * 1024,
    busy: false,
    // 每个模块独立保存最近一次结果，切标签回来不用重扫
    results: {},
    selected: new Set(),
    running: null
  };

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  const fmt = (n) => {
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0, v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return (i === 0 ? v.toFixed(0) : v.toFixed(v < 10 ? 2 : 1)) + ' ' + u[i];
  };

  const RISK_TEXT = { safe: '安全', caution: '需确认', risky: '有风险' };
  // 后端返回的固定标签也要跟着语言切换
  const BACKEND_LABELS = {
    '安全': '安全', '需确认': '需确认', '有风险': '有风险',
    'high': '高置信', 'medium': '中置信', 'low': '低置信'
  };
  function label(v) {
    const k = BACKEND_LABELS[v] || v;
    return t(k) || v;
  }

  /* 带占位符的动态文案，统一走 t() 以避免硬编码中文 */
  const M = {
    selected: () => t('已选 {n} 项 · {size} / 共 {total}', { n: 0, size: '', total: '' }), // 占位，实际用下方函数
    scanning: () => t('正在扫描…'),
    noItems: () => t('无可清理项目'),
    notScanned: () => t('尚未扫描'),
    cleaning: () => t('清理中…'),
    selectAll: () => t('全选'),
    clearAll: () => t('取消全选')
  };

  /** 已选 n 项 · size / 共 total */
  function textSelected(n, size, total) {
    return t('已选 {n} 项 · {size} / 共 {total}', { n, size, total });
  }
  /** n 项 · 共 total */
  function textTotal(n, total) {
    return t('{n} 项 · 共 {total}', { n, total });
  }
  /** 清理所选（n） */
  function textRun(n) {
    return n ? t('清理所选（{n}）', { n }) : t('清理所选');
  }

  function toast(msg, kind) {
    if (global.OpsLensApp && typeof global.OpsLensApp.toast === 'function') {
      global.OpsLensApp.toast(msg, kind);
      return;
    }
    const host = $('toast-host');
    if (!host) return;
    const n = el('div', 'toast ' + (kind || ''), msg);
    host.appendChild(n);
    setTimeout(() => n.remove(), 3200);
  }

  /* ---------------- 结果归一化 ---------------- */
  /**
   * 各扫描器返回结构不同（有的给 items，有的给 groups，有的是纯数组），
   * 这里统一成 [{ id, name, path, kind, risk, size, reason, confidence, extra, group }]。
   */
  function flatten(mod, raw) {
    if (!raw) return { items: [], meta: {} };
    if (raw.ok === false) return { items: [], meta: { error: raw.reason || 'failed' } };
    if (Array.isArray(raw)) return { items: raw.filter(Boolean), meta: {} };

    // 有 groups（AI 工具/社交软件按应用分组）
    if (Array.isArray(raw.groups)) {
      const out = [];
      for (const g of raw.groups) {
        const list = Array.isArray(g.items) ? g.items : [];
        for (const it of list) {
          out.push(Object.assign({}, it, { group: g.name || g.app || g.id }));
        }
      }
      return { items: out, meta: raw };
    }

    if (Array.isArray(raw.items)) return { items: raw.items, meta: raw };
    return { items: [], meta: raw };
  }

  function itemKey(it) {
    return it.id || it.path || (it.name + ':' + (it.size || 0));
  }

  function isSelectable(it) {
    // 只在用的、无路径的、明确标 risky 且标为「仅提示」的不允许勾选
    if (it.noDelete || it.readonly) return false;
    if (!it.path && !/^(registry|driver|cmd|info):/.test(String(it.id || ''))) return false;
    return true;
  }

  /* ---------------- 渲染 ---------------- */
  function renderList() {
    const box = $('clean-list');
    const panel = $('clean-runtime-panel');
    if (!box) return;

    const mod = state.mod;
    const conf = MODULES[mod];
    const bundle = state.results[mod];
    const raw = bundle && bundle.raw;
    const items = (bundle && bundle.items) || [];

    // 运行库单独渲染
    if (conf.special === 'runtimes') {
      box.innerHTML = '';
      box.hidden = true;
      panel.hidden = false;
      renderRuntimes(raw && raw.detail);
      return;
    }
    panel.hidden = true;
    box.hidden = false;

    box.innerHTML = '';
    if (bundle && bundle.meta && bundle.meta.error) {
      box.appendChild(el('div', 'empty', t('扫描失败：') + bundle.meta.error));
      return;
    }
    if (!items.length) {
      box.appendChild(el('div', 'empty',
        bundle ? t('未发现可清理项目') : t('选择上方模块后点击「扫描」开始')));
      return;
    }

    // 按分组渲染
    let lastGroup = null;
    for (const it of items) {
      const group = it.group || null;
      if (group && group !== lastGroup) {
        const gh = el('div', 'clean-group');
        const gName = el('span', 'cg-name', bt(group));
        gh.appendChild(gName);
        const gItems = items.filter((x) => (x.group || null) === group);
        const gSize = gItems.reduce((s, x) => s + (x.size || 0), 0);
        gh.appendChild(el('span', 'cg-meta', gItems.length + ' 项 · ' + fmt(gSize)));
        box.appendChild(gh);
        lastGroup = group;
      }
      box.appendChild(renderRow(it));
    }
  }

  function renderRow(it) {
    const key = itemKey(it);
    const row = el('div', 'clean-row');
    row.dataset.key = key;

    const selectable = isSelectable(it);
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'clean-cb';
    cb.checked = state.selected.has(key);
    cb.disabled = !selectable;
    cb.addEventListener('change', () => {
      if (cb.checked) state.selected.add(key);
      else state.selected.delete(key);
      updateToolbar();
    });
    row.appendChild(cb);

    const main = el('div', 'clean-main');

    const line1 = el('div', 'clean-line1');
    const name = el('span', 'clean-name', bt(it.name || it.path || key));
    line1.appendChild(name);
    if (it.risk) {
      const badge = el('span', 'risk-badge risk-' + it.risk, RISK_TEXT[it.risk] ? t(RISK_TEXT[it.risk]) : it.risk);
      line1.appendChild(badge);
    }
    if (it.extra && it.extra.confidence) {
      line1.appendChild(el('span', 'conf-badge conf-' + it.extra.confidence, label(it.extra.confidence)));
    }
    if (it.extra && it.extra.versions && it.extra.versions.length) {
      line1.appendChild(el('span', 'clean-tag', it.extra.versions.join(' / ')));
    }
    main.appendChild(line1);

    if (it.reason) main.appendChild(el('div', 'clean-reason', bt(it.reason)));
    const sub = it.path || (it.extra && it.extra.note) || '';
    if (sub) {
      const p = el('div', 'clean-path', sub);
      p.title = sub;
      main.appendChild(p);
    }
    row.appendChild(main);
    row.appendChild(el('div', 'clean-size', fmt(it.size)));

    return row;
  }

  function renderRuntimes(detail) {
    const host = $('rt-list');
    if (!host) return;
    host.innerHTML = '';
    const items = (detail && detail.items) || [];
    if (!items.length) {
      host.appendChild(el('div', 'empty', t('未检测到运行库信息')));
      return;
    }
    for (const r of items) {
      const row = el('div', 'rt-row');
      const left = el('div', 'rt-left');
      const title = el('div', 'rt-name');
      title.appendChild(el('span', null, bt(r.name || r.id)));
      if (r.vendor) title.appendChild(el('span', 'rt-vendor', r.vendor));
      left.appendChild(title);
      if (r.detail) left.appendChild(el('div', 'rt-detail', bt(r.detail)));
      if (r.note) left.appendChild(el('div', 'rt-detail', bt(r.note)));
      if (r.impact) left.appendChild(el('div', 'rt-impact', bt(r.impact)));
      row.appendChild(left);

      const right = el('div', 'rt-right');
      const st = r.installed
        ? el('span', 'rt-status installed', t('已安装'))
        : el('span', 'rt-status missing', t('未安装'));
      right.appendChild(st);
      if (r.versions && r.versions.length) {
        right.appendChild(el('span', 'rt-vers', r.versions.slice(0, 3).join(', ')));
      }
      row.appendChild(right);
      host.appendChild(row);
    }
  }

  function updateToolbar() {
    const sum = $('clean-summary');
    const runBtn = $('clean-run');
    const allBtn = $('clean-toggle-all');
    if (!sum) return;

    const bundle = state.results[state.mod];
    const items = (bundle && bundle.items) || [];
    const total = items.reduce((s, x) => s + (x.size || 0), 0);
    const selItems = items.filter((x) => state.selected.has(itemKey(x)));
    const selSize = selItems.reduce((s, x) => s + (x.size || 0), 0);

    // 运行库是「查看清单」型模块，没有可勾选清理项，
    // 因此不显示「无可清理项目」，改显示已检测到的数量，避免误导。
    if (MODULES[state.mod] && MODULES[state.mod].special === 'runtimes') {
      const detail = bundle && bundle.raw && bundle.raw.detail;
      const rtItems = (detail && detail.items) || [];
      const installed = rtItems.filter((r) => r.installed).length;
      sum.textContent = bundle
        ? t('已检测 {n} 项 · 已安装 {m}', { n: rtItems.length, m: installed })
        : M.notScanned();
      if (runBtn) {
        runBtn.disabled = true;
        runBtn.textContent = t('清理所选');
      }
      if (allBtn) allBtn.disabled = true;
      const notice = $('clean-notice');
      if (notice) notice.hidden = true;
      return;
    }
    if (allBtn) allBtn.disabled = false;

    if (!bundle) {
      sum.textContent = M.notScanned();
    } else if (!items.length) {
      sum.textContent = M.noItems();
    } else if (state.selected.size === 0) {
      sum.textContent = textTotal(items.length, fmt(total));
    } else {
      sum.textContent = textSelected(selItems.length, fmt(selSize), fmt(total));
    }

    if (runBtn) {
      runBtn.disabled = selItems.length === 0 || state.busy;
      runBtn.textContent = state.busy && state.running === 'execute'
        ? M.cleaning()
        : textRun(selItems.length);
    }
    if (allBtn) {
      const selectable = items.filter(isSelectable);
      const allOn = selectable.length > 0 && selectable.every((x) => state.selected.has(itemKey(x)));
      allBtn.textContent = allOn ? M.clearAll() : M.selectAll();
    }

    // 风险提示：勾选里有 caution/risky 就提示
    const notice = $('clean-notice');
    const noticeText = $('clean-notice-text');
    if (notice && noticeText) {
      const risky = selItems.filter((x) => x.risk === 'caution' || x.risk === 'risky');
      if (risky.length) {
        notice.hidden = false;
        noticeText.textContent = t(
          '所选中有 {n} 项需要确认（{names}），删除后不可恢复。',
          {
            n: risky.length,
            names: risky.slice(0, 3).map((x) => x.name).join('、') + (risky.length > 3 ? t(' 等') : '')
          }
        );
      } else {
        notice.hidden = true;
      }
    }
  }

  /* ---------------- 扫描 ---------------- */
  async function scan(mod) {
    const conf = MODULES[mod];
    if (!conf || state.busy) return;
    if (!api || typeof api[conf.scan] !== 'function') {
      toast(t('后端未就绪，无法扫描'), 'error');
      return;
    }

    state.busy = true;
    state.running = 'scan';
    const list = $('clean-list');
    if (list && state.mod === mod) {
      list.innerHTML = '';
      list.appendChild(el('div', 'empty scanning', M.scanning()));
    }
    updateToolbar();

    try {
      let args = [];
      if (conf.depth) args = [{ deep: state.depth === 'deep' }];
      else if (conf.minSize) args = [{ minSize: state.minSize, limit: 200 }];
      const raw = await api[conf.scan](...args);
      const flat = flatten(mod, raw);
      state.results[mod] = { raw, items: flat.items, meta: flat.meta, at: Date.now() };

      // 默认勾选策略：safe 且在可选范围内的自动勾上
      state.selected.clear();
      for (const it of flat.items) {
        if (it.risk === 'safe' && isSelectable(it) && it.defaultChecked !== false) {
          state.selected.add(itemKey(it));
        }
      }
    } catch (e) {
      state.results[mod] = { items: [], meta: { error: e.message }, at: Date.now() };
      toast(t('扫描出错：') + e.message, 'error');
    } finally {
      state.busy = false;
      state.running = null;
      if (state.mod === mod) renderList();
      updateToolbar();
    }
  }

  /* ---------------- 执行清理 ---------------- */
  async function run() {
    const items = (state.results[state.mod] || {}).items || [];
    const picked = items.filter((x) => state.selected.has(itemKey(x)));
    if (!picked.length) return;
    if (!api || typeof api.cleanItems !== 'function') {
      toast(t('后端未就绪，无法清理'), 'error');
      return;
    }

    const selSize = picked.reduce((s, x) => s + (x.size || 0), 0);
    const names = picked.slice(0, 5).map((x) => x.name).join('、');
    const ok = await confirmSheet({
      title: t('确认清理'),
      desc: t('将删除 {n} 项，预计释放 {size}。', { n: picked.length, size: fmt(selSize) })
        + t('文件会优先移入回收站，可在回收站恢复。'),
      rows: [
        [t('项目'), names + (picked.length > 5 ? t(' 等') : '')],
        [t('释放空间'), fmt(selSize)],
        [t('不可恢复项'), String(picked.filter((x) => x.risk !== 'safe').length)]
      ],
      danger: picked.some((x) => x.risk === 'risky')
    });
    if (!ok) return;

    state.busy = true;
    state.running = 'execute';
    updateToolbar();

    try {
      const res = await api.cleanItems({
        ids: picked.map(itemKey),
        catalog: items,
        dryRun: false
      });
      if (res && res.ok === false) {
        toast(t('清理失败：') + (res.message || res.reason || t('未知原因')), 'error');
      } else {
        const freed = res && res.freedText ? res.freedText : fmt(selSize);
        const failed = res && res.failed ? res.failed : 0;
        toast(t('已释放 {size}', { size: freed }) + (failed ? '，' + failed + t(' 项失败') : ''),
          failed ? 'warn' : 'ok');
        // 清理后重扫当前模块，列表反映真实状态
        state.selected.clear();
        state.busy = false;
        state.running = null;
        await scan(state.mod);
        return;
      }
    } catch (e) {
      toast(t('清理出错：') + e.message, 'error');
    } finally {
      state.busy = false;
      state.running = null;
      updateToolbar();
    }
  }

  /** 复用主界面的确认面板；若不存在则退回原生 confirm */
  function confirmSheet(opts) {
    return new Promise((resolve) => {
      const mask = $('sheet-mask');
      if (!mask || !mask.classList.contains('show')) {
        // 尝试调用 app.js 暴露的统一确认
        if (global.OpsLensApp && typeof global.OpsLensApp.confirm === 'function') {
          global.OpsLensApp.confirm(opts).then(resolve);
          return;
        }
      }
      if (!mask) { resolve(window.confirm(opts.desc)); return; }

      const title = $('sheet-title');
      const desc = $('sheet-desc');
      const rows = $('sheet-rows');
      const okBtn = $('sheet-ok');
      const cancelBtn = $('sheet-cancel');
      if (title) title.textContent = opts.title || t('操作确认');
      if (desc) desc.textContent = opts.desc || '';
      if (rows) {
        rows.innerHTML = '';
        for (const [k, v] of opts.rows || []) {
          const r = el('div', 'sheet-row');
          r.appendChild(el('span', 'sr-key', k));
          r.appendChild(el('span', 'sr-val', v));
          rows.appendChild(r);
        }
      }
      if (okBtn) okBtn.classList.toggle('danger', !!opts.danger);
      mask.classList.add('show');

      const done = (v) => {
        mask.classList.remove('show');
        okBtn.removeEventListener('click', onOk);
        cancelBtn.removeEventListener('click', onCancel);
        mask.removeEventListener('click', onMask);
        resolve(v);
      };
      const onOk = () => done(true);
      const onCancel = () => done(false);
      const onMask = (e) => { if (e.target === mask) done(false); };

      okBtn.addEventListener('click', onOk);
      cancelBtn.addEventListener('click', onCancel);
      mask.addEventListener('click', onMask);
    });
  }

  /* ---------------- 标签与工具栏 ---------------- */
  function selectMod(mod) {
    if (!MODULES[mod]) return;
    state.mod = mod;
    state.selected.clear();

    document.querySelectorAll('.clean-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.mod === mod);
    });

    const conf = MODULES[mod];
    const depth = $('clean-depth');
    const minSize = $('clean-minsize');
    if (depth) depth.hidden = !conf.depth;
    if (minSize) minSize.hidden = !conf.minSize;

    // 切到新模块时，若有缓存直接展示，否则清空等待扫描
    if (state.results[mod]) {
      const items = state.results[mod].items || [];
      for (const it of items) {
        if (it.risk === 'safe' && isSelectable(it) && it.defaultChecked !== false) {
          state.selected.add(itemKey(it));
        }
      }
    }
    renderList();
    updateToolbar();
  }

  function bind() {
    const tabs = $('clean-tabs');
    if (tabs) {
      tabs.addEventListener('click', (e) => {
        const b = e.target.closest('.clean-tab');
        if (b) selectMod(b.dataset.mod);
      });
    }

    const scanBtn = $('clean-scan');
    if (scanBtn) scanBtn.addEventListener('click', () => scan(state.mod));

    const scanAll = $('clean-scan-all');
    if (scanAll) {
      scanAll.addEventListener('click', async () => {
        if (state.busy) return;
        scanAll.disabled = true;
        scanAll.textContent = M.scanning();
        for (const m of Object.keys(MODULES)) {
          if (m === 'runtimes') continue;
          state.busy = false; // 逐个串行，允许内部推进
          await scan(m);
        }
        scanAll.disabled = false;
        scanAll.textContent = t('全部扫描');
        selectMod(state.mod);
      });
    }

    const depth = $('clean-depth');
    if (depth) {
      depth.addEventListener('click', (e) => {
        const b = e.target.closest('.seg');
        if (!b) return;
        state.depth = b.dataset.depth;
        depth.querySelectorAll('.seg').forEach((x) => x.classList.toggle('active', x === b));
        scan(state.mod);
      });
    }

    const minSize = $('clean-minsize');
    if (minSize) {
      minSize.addEventListener('click', (e) => {
        const b = e.target.closest('.seg');
        if (!b) return;
        state.minSize = Number(b.dataset.size) || 200 * 1024 * 1024;
        minSize.querySelectorAll('.seg').forEach((x) => x.classList.toggle('active', x === b));
        scan(state.mod);
      });
    }

    const runBtn = $('clean-run');
    if (runBtn) runBtn.addEventListener('click', run);

    const allBtn = $('clean-toggle-all');
    if (allBtn) {
      allBtn.addEventListener('click', () => {
        const items = (state.results[state.mod] || {}).items || [];
        const selectable = items.filter(isSelectable);
        const allOn = selectable.length > 0 && selectable.every((x) => state.selected.has(itemKey(x)));
        if (allOn) state.selected.clear();
        else for (const x of selectable) state.selected.add(itemKey(x));
        renderList();
        updateToolbar();
      });
    }

    // 语言切换后重绘（列表里的风险标签要跟着变）
    document.addEventListener('i18n:changed', () => {
      // 动态渲染的文本（侦测结果名称、原因说明）不经过 applyStatic 的文本节点，
      // 因此切换语言后必须整表重绘，否则会留一堆原始中文。
      renderList();
      updateToolbar();
    });

    // 扫描进度
    if (api && typeof api.onScanProgress === 'function') {
      api.onScanProgress((p) => {
        if (!p || !p.module) return;
        const cur = $('clean-list');
        if (cur && state.running === 'scan' && p.module === state.mod) {
          cur.innerHTML = '';
          cur.appendChild(el('div', 'empty scanning',
            p.phase === 'done' ? t('正在整理结果…') : M.scanning()));
        }
      });
    }
  }

  function init() {
    bind();
    selectMod('junk');
  }

  global.CleanPage = { init, selectMod, scan, state };
})(window);
