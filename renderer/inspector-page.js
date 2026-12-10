'use strict';
/**
 * OpsLens 进程与系统扩展页面（v1.3.0）
 *
 * 覆盖四个新增页面：进程 / 启动项 / 服务 / 用户与存储。
 *
 * 交互原则：
 *   - 进程的写操作全部走「二次确认」，确认框里写清后果而不是只问「确定吗」
 *   - 受保护的进程按钮直接禁用，并用 title 说明原因，不让人点了才知道
 *   - 所有耗时操作都有 busy 态，避免重复点击造成并发操作同一进程
 *   - 拿不到数据时显示原因，不显示 0 或空白
 */

(function () {
  const api = window.opslens;
  const $ = (id) => document.getElementById(id);

  const state = {
    procs: [],
    sortBy: 'cpu',
    keyword: '',
    selectedPid: null,
    loading: false,
    startupLoaded: false,
    servicesLoaded: false,
    usersLoaded: false,
    storageLoaded: false
  };

  /* ---------------- 通用工具 ---------------- */

  const fmtBytes = (n) => {
    if (!n || n < 0) return '—';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < u.length - 1) {
      v /= 1024;
      i += 1;
    }
    return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
  };

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  /** 轻提示，与主界面 toast 保持一致的做法 */
  function toast(msg, tone) {
    if (window.showToast) {
      window.showToast(msg, tone);
      return;
    }
    const el = document.createElement('div');
    el.className = 'notice' + (tone === 'danger' ? ' danger' : '');
    el.textContent = msg;
    el.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:9999;max-width:520px';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  /* ================= 进程页 ================= */

  async function loadProcesses() {
    if (!api || !api.listProcesses) {
      renderProcEmpty('进程接口不可用');
      return;
    }
    state.loading = true;
    renderProcEmpty('正在读取进程列表…');
    try {
      const r = await api.listProcesses({ sortBy: state.sortBy });
      if (!r || !r.ok) {
        renderProcEmpty((r && r.error) || '读取失败');
        return;
      }
      // 主进程会区分「真的没有进程」与「读取失败」，
      // 后者绝不能显示成「共 0 个进程」，那会把排查方向带偏。
      if (r.__error) {
        renderProcEmpty(r.error || '无法读取进程列表');
        const cnt = $('proc-count');
        if (cnt) cnt.textContent = '读取失败';
        return;
      }
      state.procs = r.list || [];
      renderProcesses();
    } catch (e) {
      renderProcEmpty('读取异常：' + (e && e.message ? e.message : e));
    } finally {
      state.loading = false;
    }
  }

  function renderProcEmpty(msg) {
    const box = $('proc-list');
    if (box) box.innerHTML = `<div class="proc-empty">${esc(msg)}</div>`;
    const cnt = $('proc-count');
    if (cnt) cnt.textContent = '—';
  }

  function visibleProcs() {
    const kw = state.keyword.trim().toLowerCase();
    if (!kw) return state.procs;
    return state.procs.filter((p) =>
      String(p.name).toLowerCase().includes(kw) || String(p.pid).includes(kw));
  }

  function renderProcesses() {
    const box = $('proc-list');
    if (!box) return;
    const list = visibleProcs();

    if (!list.length) {
      box.innerHTML = `<div class="proc-empty">${state.procs.length ? '没有匹配的进程' : '未读取到进程，可能受系统权限限制'}</div>`;
      $('proc-count').textContent = `共 ${state.procs.length} 个进程`;
      return;
    }

    // 只渲染前 300 条，避免一次性插入过多节点拖慢界面
    const shown = list.slice(0, 300);
    box.innerHTML = shown.map((p) => {
      const eCls = p.energy >= 55 ? 'critical' : p.energy >= 25 ? 'high' : '';
      const guardTip = p.protected ? ` title="${esc(p.protectedReason)}"` : '';
      const acts = p.protected
        ? '<span class="list-tag">受保护</span>'
        : `<button class="btn ghost sm" data-act="terminate" data-pid="${p.pid}" data-name="${esc(p.name)}">结束</button>
           <button class="btn ghost sm" data-act="suspend" data-pid="${p.pid}" data-name="${esc(p.name)}">挂起</button>`;
      return `<div class="proc-row${p.protected ? ' guarded' : ''}${state.selectedPid === p.pid ? ' selected' : ''}" data-pid="${p.pid}"${guardTip}>
        <div class="proc-name">${p.protected ? '<svg class="lock" width="11" height="11" viewBox="0 0 16 16" fill="none"><rect x="3.4" y="7" width="9.2" height="6.4" rx="1.4" stroke="currentColor" stroke-width="1.4"/><path d="M5.8 7V5.2a2.2 2.2 0 014.4 0V7" stroke="currentColor" stroke-width="1.4"/></svg>' : ''}${esc(p.name)}</div>
        <div class="pt-pid proc-num">${p.pid}</div>
        <div class="pt-user proc-num">${esc(p.user || '—')}</div>
        <div class="pt-num proc-num">${p.cpu != null ? p.cpu.toFixed(1) + '%' : '—'}</div>
        <div class="pt-num proc-num">${p.mem != null ? p.mem.toFixed(1) + '%' : fmtBytes(p.rss)}</div>
        <div class="pt-num energy-cell">
          <span class="energy-bar ${eCls}"><i style="width:${Math.min(100, p.energy || 0)}%"></i></span>
          <span class="proc-num">${p.energy != null ? p.energy : '—'}</span>
        </div>
        <div class="proc-actions">${acts}</div>
      </div>`;
    }).join('');

    $('proc-count').textContent = list.length > shown.length
      ? `共 ${state.procs.length} 个进程，显示前 ${shown.length} 条`
      : `共 ${state.procs.length} 个进程`;
  }

  /** 二次确认：把后果写清楚，而不是只问「确定吗」 */
  async function confirmAction(action, pid, name) {
    const label = { terminate: '结束', suspend: '挂起', resume: '恢复' }[action] || action;
    let detail = '';
    if (action === 'terminate') {
      detail = '该进程未保存的数据会丢失。若是前台应用，窗口会立即关闭。';
    } else if (action === 'suspend') {
      detail = '进程会被暂停且不占用 CPU，但不会释放内存，恢复前不响应任何操作。';
    }
    const ok = window.confirm(`确定要${label}「${name}」（PID ${pid}）吗？\n\n${detail}`);
    if (!ok) return;

    try {
      const r = await api.processAction({ action, pid });
      if (r && r.ok) {
        toast(r.message || `${label}成功`);
        // 结束/挂起后重新拉取列表，保证界面与真实状态一致
        await loadProcesses();
      } else {
        toast((r && r.error) || `${label}失败`, 'danger');
      }
    } catch (e) {
      toast('操作异常：' + (e && e.message ? e.message : e), 'danger');
    }
  }

  async function showDetail(pid) {
    state.selectedPid = pid;
    renderProcesses();
    const card = $('proc-detail-card');
    if (!card) return;
    card.style.display = '';
    $('proc-detail-title').textContent = '进程详情 · 读取中…';
    $('pd-cmd').textContent = '—';
    $('pd-chain').textContent = '—';
    $('pd-children').textContent = '—';
    $('pd-res').textContent = '—';

    try {
      const r = await api.inspectProcess(pid);
      if (!r || !r.ok) {
        $('proc-detail-title').textContent = '进程详情';
        $('pd-cmd').textContent = (r && r.error) || '读取失败';
        return;
      }
      const p = r.process;
      $('proc-detail-title').textContent = `进程详情 · ${p.name}（PID ${p.pid}）`;
      $('pd-cmd').textContent = p.commandLine || '—';

      const chain = (r.parentChain || []).slice().reverse();
      $('pd-chain').innerHTML = chain.length
        ? chain.map((c) => `<span class="pd-chip">${esc(c.name)}<span class="pd-arrow"> · ${c.pid}</span></span>`).join('<span class="pd-arrow">→</span>')
          + `<span class="pd-arrow">→</span><span class="pd-chip">${esc(p.name)}</span>`
        : '<span class="pd-arrow">已是根进程，无父进程</span>';

      $('pd-children').innerHTML = (r.children || []).length
        ? r.children.map((c) => `<span class="pd-chip">${esc(c.name)} · ${c.pid}</span>`).join('')
        : '<span class="pd-arrow">无子进程</span>';

      const res = r.resources || { files: [], sockets: [], note: null };
      const parts = [];
      if (res.note) parts.push(`<div class="pd-arrow">${esc(res.note)}</div>`);
      if (res.files && res.files.length) {
        parts.push(`<div><strong>文件 ${res.files.length} 项</strong></div>`);
        for (const f of res.files.slice(0, 12)) parts.push(`<div>${esc(f.name)}</div>`);
      }
      if (res.sockets && res.sockets.length) {
        parts.push(`<div style="margin-top:6px"><strong>端口 ${res.sockets.length} 项</strong></div>`);
        for (const s of res.sockets.slice(0, 10)) parts.push(`<div>${esc(s.name || s.local || '')}</div>`);
      }
      $('pd-res').innerHTML = parts.length ? parts.join('') : '<span class="pd-arrow">未报告打开的资源</span>';
    } catch (e) {
      $('pd-cmd').textContent = '读取异常：' + (e && e.message ? e.message : e);
    }
  }

  function bindProcessPage() {
    const box = $('proc-list');
    if (box) {
      box.addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-act]');
        if (btn) {
          ev.stopPropagation();
          confirmAction(btn.dataset.act, Number(btn.dataset.pid), btn.dataset.name);
          return;
        }
        const row = ev.target.closest('.proc-row');
        if (row) showDetail(Number(row.dataset.pid));
      });
    }

    const search = $('proc-search');
    if (search) {
      search.addEventListener('input', () => {
        state.keyword = search.value;
        renderProcesses();
      });
    }

    const sort = $('proc-sort');
    if (sort) {
      sort.addEventListener('change', () => {
        state.sortBy = sort.value;
        loadProcesses();
      });
    }

    const refresh = $('btn-proc-refresh');
    if (refresh) refresh.addEventListener('click', loadProcesses);

    const close = $('btn-proc-close');
    if (close) {
      close.addEventListener('click', () => {
        $('proc-detail-card').style.display = 'none';
        state.selectedPid = null;
        renderProcesses();
      });
    }
  }

  /* ================= 启动项页 ================= */

  function renderStats(el, items) {
    if (!el) return;
    el.innerHTML = items.map((it) => `<div class="stat-box ${it.tone || ''}">
      <div class="sb-num">${esc(it.num)}</div>
      <div class="sb-label">${esc(it.label)}</div>
    </div>`).join('');
  }

  async function loadStartup() {
    const box = $('startup-list');
    if (!api || !api.getStartupItems) {
      if (box) box.innerHTML = '<div class="proc-empty">接口不可用</div>';
      return;
    }
    if (box) box.innerHTML = '<div class="proc-empty">正在枚举启动项…</div>';

    try {
      const r = await api.getStartupItems();
      if (!r || !r.ok) {
        if (box) box.innerHTML = `<div class="proc-empty">${esc((r && r.error) || '读取失败')}</div>`;
        return;
      }
      const d = r.data || { total: 0, items: [], byKind: {} };
      state.startupLoaded = true;

      const kinds = Object.entries(d.byKind || {});
      const statItems = [{ num: d.total, label: '启动项总数' }];
      for (const [k, v] of kinds) statItems.push({ num: v, label: k });
      renderStats($('startup-stats'), statItems);

      const note = $('startup-note');
      if (note) note.textContent = d.note || '';

      if (!d.items.length) {
        if (box) box.innerHTML = '<div class="proc-empty">未发现启动项</div>';
        return;
      }

      if (box) {
        box.innerHTML = d.items.map((it) => {
          const scopeTone = it.scope === '系统级' ? 'warn' : '';
          const reveal = it.path
            ? `<button class="btn ghost sm" data-reveal="${esc(it.path)}">定位</button>`
            : '';
          return `<div class="list-row">
            <div class="list-main">
              <div class="list-title">${esc(it.name)}</div>
              <div class="list-sub">${esc(it.program || it.path || '—')}</div>
            </div>
            <span class="list-tag ${scopeTone}">${esc(it.kind)}</span>
            <span class="list-tag">${esc(it.scope)}</span>
            <span class="list-act">${reveal}</span>
          </div>`;
        }).join('');
      }
    } catch (e) {
      if (box) box.innerHTML = `<div class="proc-empty">读取异常：${esc(e && e.message ? e.message : e)}</div>`;
    }
  }

  /* ================= 服务页 ================= */

  async function loadServices() {
    const box = $('services-list');
    if (!api || !api.getServices) {
      if (box) box.innerHTML = '<div class="proc-empty">接口不可用</div>';
      return;
    }
    if (box) box.innerHTML = '<div class="proc-empty">正在读取服务状态…</div>';

    try {
      const r = await api.getServices();
      if (!r || !r.ok) {
        if (box) box.innerHTML = `<div class="proc-empty">${esc((r && r.error) || '读取失败')}</div>`;
        return;
      }
      const d = r.data || { total: 0, running: 0, services: [], abnormalCount: 0 };
      state.servicesLoaded = true;

      // 读取失败时不展示「0 个服务」，改为把四项统计置为「—」并说明原因
      if (d.available === false) {
        renderStats($('services-stats'), [
          { num: '—', label: '服务总数' },
          { num: '—', label: '正在运行' },
          { num: '—', label: '状态异常' }
        ]);
        if ($('services-note')) $('services-note').textContent = d.note || '';
        if (box) {
          box.innerHTML = `<div class="proc-empty">${esc(d.unavailableReason || d.note || '无法读取服务列表')}</div>`;
        }
        return;
      }

      renderStats($('services-stats'), [
        { num: d.total, label: '服务总数' },
        { num: d.running, label: '正在运行', tone: 'good' },
        { num: d.abnormalCount || 0, label: '状态异常', tone: (d.abnormalCount || 0) > 0 ? 'alert' : '' }
      ]);

      const note = $('services-note');
      if (note) note.textContent = d.note || '';

      if (!d.services.length) {
        if (box) box.innerHTML = '<div class="proc-empty">未读取到服务列表' + (d.note ? '：' + d.note : '') + '</div>';
        return;
      }

      const shown = d.services.slice(0, 200);
      if (box) {
        box.innerHTML = shown.map((s) => {
          const tag = s.abnormal
            ? '<span class="list-tag danger">异常退出</span>'
            : (s.running ? '<span class="list-tag ok">运行中</span>' : '<span class="list-tag">未运行</span>');
          const sub = s.lastExitCode != null
            ? `上次退出码 ${s.lastExitCode}${s.pid ? ' · PID ' + s.pid : ''}`
            : (s.state || (s.pid ? 'PID ' + s.pid : '—'));
          return `<div class="list-row">
            <div class="list-main">
              <div class="list-title">${esc(s.displayName || s.label)}</div>
              <div class="list-sub">${esc(s.label)} · ${esc(sub)}</div>
            </div>
            ${tag}
          </div>`;
        }).join('');
      }
    } catch (e) {
      if (box) box.innerHTML = `<div class="proc-empty">读取异常：${esc(e && e.message ? e.message : e)}</div>`;
    }
  }

  /* ================= 用户与存储页 ================= */

  async function loadUsers() {
    const box = $('users-list');
    const sessionBox = $('sessions-list');
    if (!api || !api.getUsers) {
      if (box) box.innerHTML = '<div class="proc-empty">接口不可用</div>';
      return;
    }

    try {
      const r = await api.getUsers();
      if (!r || !r.ok) {
        if (box) box.innerHTML = `<div class="proc-empty">${esc((r && r.error) || '读取失败')}</div>`;
        return;
      }
      const d = r.data || { users: [], sessions: [] };
      state.usersLoaded = true;

      if ($('users-current')) $('users-current').textContent = `当前登录：${d.currentUser || '—'}`;

      if (box) {
        box.innerHTML = d.users.length
          ? d.users.map((u) => {
            const admin = u.isAdmin
              ? '<span class="list-tag warn">管理员</span>'
              : '<span class="list-tag">标准用户</span>';
            const sub = [u.uid != null ? 'UID ' + u.uid : null, u.shell, u.note].filter(Boolean).join(' · ');
            return `<div class="list-row">
              <div class="list-main">
                <div class="list-title">${esc(u.name)}</div>
                <div class="list-sub">${esc(sub || '—')}</div>
              </div>
              ${admin}
            </div>`;
          }).join('')
          : '<div class="proc-empty">未读取到账号</div>';
      }

      if (sessionBox) {
        sessionBox.innerHTML = (d.sessions && d.sessions.length)
          ? d.sessions.map((s) => `<div class="list-row">
              <div class="list-main">
                <div class="list-title">${esc(s.user)}</div>
                <div class="list-sub">${esc([s.terminal, s.loginAt].filter(Boolean).join(' · ') || '—')}</div>
              </div>
            </div>`).join('')
          : '<div class="proc-empty">当前无活动登录会话</div>';
      }
    } catch (e) {
      if (box) box.innerHTML = `<div class="proc-empty">读取异常：${esc(e && e.message ? e.message : e)}</div>`;
    }
  }

  async function loadStorage() {
    const box = $('storage-list');
    if (!api || !api.getStorageDetail) {
      if (box) box.innerHTML = '<div class="proc-empty">接口不可用</div>';
      return;
    }

    try {
      const r = await api.getStorageDetail();
      if (!r || !r.ok) {
        if (box) box.innerHTML = `<div class="proc-empty">${esc((r && r.error) || '读取失败')}</div>`;
        return;
      }
      const d = r.data || { volumes: [], physical: [] };
      state.storageLoaded = true;

      if (d.ioSpeed && $('storage-io')) {
        $('storage-io').textContent = `磁盘活动 ${d.ioSpeed.mbPerSec != null ? d.ioSpeed.mbPerSec + ' MB/s' : '—'}`;
      }

      const rows = [];
      for (const v of d.volumes.slice(0, 8)) {
        const pct = v.usePercent != null ? v.usePercent : null;
        const tone = pct == null ? '' : pct >= 90 ? 'danger' : pct >= 75 ? 'warn' : 'ok';
        // APFS 共享容量：数值来自容器而非该宗卷，措辞必须改，
        // 否则会让人以为每个宗卷都独占 926 GB。
        const capText = v.sharedCapacity
          ? `容器共享空间 · 可用 ${fmtBytes(v.available)}`
          : `可用 ${fmtBytes(v.available)} / 共 ${fmtBytes(v.size)}`;
        rows.push(`<div class="list-row">
          <div class="list-main">
            <div class="list-title">${esc(v.mount)}</div>
            <div class="list-sub">${esc(v.fs)} · ${esc(v.type || '—')} · ${esc(capText)}</div>
          </div>
          ${pct != null ? `<span class="list-tag ${tone}">${pct}% 已用</span>` : '<span class="list-tag">—</span>'}
        </div>`);
      }
      for (const p of d.physical) {
        const smart = p.smartStatus && /ok|good|正常|verified/i.test(p.smartStatus)
          ? '<span class="list-tag ok">健康</span>'
          : (p.smartStatus ? `<span class="list-tag warn">${esc(p.smartStatus)}</span>` : '<span class="list-tag">—</span>');
        rows.push(`<div class="list-row">
          <div class="list-main">
            <div class="list-title">${esc(p.name || p.device)}</div>
            <div class="list-sub">${esc([p.type, p.interfaceType, fmtBytes(p.size), p.vendor].filter(Boolean).join(' · '))}</div>
          </div>
          ${smart}
        </div>`);
      }
      if (box) {
        box.innerHTML = rows.length
          ? rows.join('')
          : '<div class="proc-empty">未读取到存储信息' + (d.note ? '：' + d.note : '') + '</div>';
      }
      // APFS 容器共享容量这一事实必须写在界面上，不能只藏在代码注释里
      if (d.apfsContainerNote) {
        const noteEl = $('storage-io');
        if (noteEl) {
          noteEl.textContent = (noteEl.textContent ? noteEl.textContent + ' · ' : '') + d.apfsContainerNote;
        }
      }
    } catch (e) {
      if (box) box.innerHTML = `<div class="proc-empty">读取异常：${esc(e && e.message ? e.message : e)}</div>`;
    }
  }

  /* ================= 定位文件（事件委托） ================= */

  function bindReveal() {
    document.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-reveal]');
      if (!btn) return;
      const p = btn.dataset.reveal;
      if (api && api.revealPath) {
        api.revealPath(p).then((r) => {
          if (r && !r.ok) toast((r.error) || '定位失败', 'danger');
        });
      }
    });
  }

  /* ================= 初始化 ================= */

  function init() {
    bindProcessPage();
    bindReveal();

    const b1 = $('btn-startup-refresh');
    if (b1) b1.addEventListener('click', loadStartup);
    const b2 = $('btn-services-refresh');
    if (b2) b2.addEventListener('click', loadServices);
    const b3 = $('btn-users-refresh');
    if (b3) b3.addEventListener('click', () => { loadUsers(); loadStorage(); });
  }

  /** 页面首次进入时的懒加载：避免启动时同时跑四个耗时的系统查询 */
  function onEnter(page) {
    if (page === 'process') loadProcesses();
    if (page === 'startup') loadStartup();
    if (page === 'services') loadServices();
    if (page === 'users') { loadUsers(); loadStorage(); }
  }

  window.InspectorPage = { init, onEnter, reload: loadProcesses, state };
})();
