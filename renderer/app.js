'use strict';
/* OpsLens 渲染层 */

const $ = (id) => document.getElementById(id);
const api = window.opslens;

const state = {
  snapshot: null,
  history: { cpu: [], mem: [], netRx: [], netTx: [] },
  evaluation: null,
  net: null,
  probeRunning: false,
  procSort: 'cpu',
  page: 'overview'
};

/* 系统盘识别：Windows 取 C 盘，macOS/Linux 取根分区。不能硬编码 C: */
function findSystemDisk(disks) {
  if (!Array.isArray(disks) || disks.length === 0) return null;
  const winC = disks.find((d) => /^[A-Za-z]:/.test(d.mount) && d.mount.toUpperCase().startsWith('C'));
  if (winC) return winC;
  return disks.find((d) => d.mount === '/') || disks[0];
}

const STATUS_TEXT = { ok: '正常', suspect: '可疑', fail: '异常', skipped: '未检测', unknown: '未知' };
const STATUS_CLASS = { ok: 'ok', suspect: 'suspect', fail: 'fail', skipped: 'skipped', unknown: 'unknown' };

/* ---------------- 工具 ---------------- */

function bytesToGB(b) {
  if (!b) return 0;
  return Math.round((b / 1024 / 1024 / 1024) * 10) / 10;
}

function fmtSpeed(bytesPerSec) {
  if (!bytesPerSec || bytesPerSec < 1) return '0 B/s';
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let v = bytesPerSec;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

function toneOf(percent, warnAt = 75, failAt = 90) {
  if (percent >= failAt) return 'fail';
  if (percent >= warnAt) return 'warn';
  return '';
}

let toastTimer = null;
function toast(msg, ms = 2600) {
  const host = $('toast-host');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s ease, transform .25s ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    setTimeout(() => el.remove(), 260);
  }, ms);
}

/* ---------------- 页面切换 ---------------- */

function switchPage(name) {
  state.page = name;
  document.querySelectorAll('.nav-item').forEach((n) => {
    n.classList.toggle('active', n.dataset.page === name);
  });
  document.querySelectorAll('.page').forEach((p) => {
    p.classList.toggle('active', p.id === `page-${name}`);
  });
  $('content').scrollTop = 0;

  if (name === 'system') {
    refreshProcesses();
    renderCores();
    renderMemory();
    loadRuntimes(false);
  }
  if (name === 'report') refreshSummary();
  if (name === 'network') {
    renderLayerDetails();
    renderRates();
    loadLocalInfo();
    loadWifiBlock();
    refreshLogs();
    if (spectrumData) renderWifiList();
    // 进入网络页即自动扫描一次，之后由定时器周期性刷新
    startAutoScan();
  } else {
    stopAutoScan();
  }
  if (name === 'display') refreshDisplays();
  if (name === 'process' || name === 'startup' || name === 'services' || name === 'users') {
    // 四个新增页面共用懒加载入口，避免启动时同时发起多个耗时的系统查询
    if (window.InspectorPage) window.InspectorPage.onEnter(name);
  }
  if (name === 'settings') {
    renderDeviceInfo();
    syncSettingsUi();
  }
  if (name === 'clean') {
    // 首次进入自动扫描当前模块；之后再进入沿用缓存，避免反复扫盘
    if (window.CleanPage) {
      const mod = window.CleanPage.state.mod;
      if (!window.CleanPage.state.results[mod]) window.CleanPage.scan(mod);
    }
  }
  if (name === 'network') renderLayerDetails();

  /**
   * 所有页面一开始就在 DOM 里（只是 hidden），
   * 但 applyStatic 只在 setLang 时跑一次。若某页的静态文案从没被遍历过，
   * 切语言后仍会留中文。所以每次切页都对当前页补跑一次，成本很低。
   */
  if (window.I18N) window.I18N.applyStatic(document.getElementById('page-' + name));
}

document.querySelectorAll('.nav-item').forEach((n) => {
  n.addEventListener('click', () => switchPage(n.dataset.page));
});

/* ---------------- 健康度渲染 ---------------- */

const CIRC = 2 * Math.PI * 60;

function renderHealth(ev) {
  if (!ev) return;
  const tone = ev.tone === 'ok' ? '#34C759' : ev.tone === 'warn' ? '#FF9500' : '#FF3B30';
  const bar = $('ring-bar');
  const offset = CIRC * (1 - Math.max(0, Math.min(100, ev.score)) / 100);
  bar.style.stroke = tone;
  bar.style.strokeDasharray = String(CIRC);
  bar.style.strokeDashoffset = String(offset);

  $('score-num').textContent = String(ev.score);
  const g = $('score-grade');
  g.textContent = ev.grade;
  g.className = 'score-grade ' + (ev.tone === 'ok' ? 'grade-ok' : ev.tone === 'warn' ? 'grade-warn' : 'grade-fail');

  $('hero-explain').innerHTML = `
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" style="opacity:.55">
      <circle cx="8" cy="8" r="6.4" stroke="currentColor" stroke-width="1.2"/>
      <path d="M8 7.2v4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
      <circle cx="8" cy="4.9" r=".85" fill="currentColor"/>
    </svg>
    <span>${escapeHtml(ev.explanation || '')}</span>`;

  // 结论
  const net = state.net;
  const concl = net && net.conclusion;
  if (concl) {
    $('c-phenomenon').textContent = concl.phenomenon;
    $('c-attribution').textContent = concl.attribution;
    $('c-advice').textContent = concl.advice;
  }
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

/* ---------------- 六层状态 ---------------- */

function renderLayers(layers) {
  if (!layers || layers.length === 0) return;
  const wrap = $('layers');
  wrap.innerHTML = '';
  const shortName = { L1: '网卡', L2: '网关', L3: 'DNS', L4: '出口', L5: '目标服务', L6: '链路质量' };

  layers.forEach((l) => {
    const div = document.createElement('div');
    div.className = 'layer ' + (STATUS_CLASS[l.status] || 'unknown');
    div.dataset.layer = l.id;

    let val = '—';
    const d = l.data || {};
    if (l.id === 'L1') {
      val = d.linkSpeed ? `${d.linkSpeed} Mbps` : (d.connected ? '已连接' : '未连接');
      if (d.wifi && d.signal !== null && d.signal !== undefined) val = `${d.signal}%`;
    } else if (l.id === 'L2') {
      // 优先展示 ICMP 时延；ICMP 不通但 ARP/TCP 确认在线时，展示确认方式而非「不可达」
      if (d.ping && d.ping.ok && d.ping.avg !== null) {
        val = `${d.ping.avg} ms`;
      } else if (d.arp && d.arp.ok) {
        val = 'ARP 在线';
      } else if (d.tcpProbe && d.tcpProbe.ok) {
        val = `TCP ${d.tcpProbe.ms} ms`;
      } else {
        val = '不可达';
      }
    } else if (l.id === 'L3') {
      val = d.avgMs ? `${d.avgMs} ms` : '失败';
    } else if (l.id === 'L4') {
      const nodes = d.nodes || [];
      const ok = nodes.filter((n) => n.ok);
      val = ok.length ? `${Math.min(...ok.map((n) => n.avg || 999))} ms` : '不可达';
    } else if (l.id === 'L5') {
      const rs = d.results || [];
      const okCount = rs.filter((r) => r.tcp && r.tcp.ok).length;
      val = rs.length ? `${okCount}/${rs.length}` : '—';
    } else if (l.id === 'L6') {
      const q = d.quality;
      val = q && q.ok ? `${q.avg} ms` : '失败';
    }
    if (l.status === 'skipped') val = '未检测';

    div.innerHTML = `
      <div class="layer-bar"></div>
      <div class="layer-name">${shortName[l.id] || l.name}</div>
      <div class="layer-val">${escapeHtml(val)}</div>`;
    div.addEventListener('click', () => {
      switchPage('network');
      setTimeout(() => {
        const target = document.querySelector(`.layer-detail[data-layer="${l.id}"]`);
        if (target) {
          target.classList.add('open');
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 120);
    });
    wrap.appendChild(div);
  });
}

/* ---------------- 指标卡 ---------------- */

function renderMetrics(sys) {
  if (!sys) return;

  // CPU
  const cpu = sys.cpu || {};
  $('v-cpu').innerHTML = `${cpu.usage || 0}<small>%</small>`;
  $('f-cpu').style.width = `${Math.min(100, cpu.usage || 0)}%`;
  $('f-cpu').className = 'metric-fill ' + toneOf(cpu.usage || 0);
  $('s-cpu').textContent = `${cpu.cores || '—'} 核${cpu.temp ? ' · ' + cpu.temp + '°C' : ''}`;

  // 内存
  const mem = sys.mem || {};
  const usedGB = bytesToGB(mem.used);
  const totalGB = bytesToGB(mem.total);
  $('v-mem').innerHTML = `${usedGB}<small> / ${totalGB} GB</small>`;
  $('f-mem').style.width = `${Math.min(100, mem.percent || 0)}%`;
  $('f-mem').className = 'metric-fill ' + toneOf(mem.percent || 0, 85, 95);
  $('s-mem').textContent = `占用 ${mem.percent || 0}% · 可用 ${bytesToGB(mem.available)} GB`;

  // 磁盘
  const disks = sys.disks || [];
  const sysDisk = findSystemDisk(disks);
  if (sysDisk) {
    $('v-disk').innerHTML = `${sysDisk.usePercent}<small>% 已用</small>`;
    $('f-disk').style.width = `${sysDisk.usePercent}%`;
    $('f-disk').className = 'metric-fill ' + toneOf(sysDisk.usePercent, 80, 90);
    $('s-disk').textContent = `剩余 ${bytesToGB(sysDisk.available)} GB`;
  }

  // 温度
  const temp = cpu.temp;
  if (temp) {
    $('v-temp').innerHTML = `${temp}<small>°C</small>`;
    $('f-temp').style.width = `${Math.min(100, (temp / 100) * 100)}%`;
    $('f-temp').className = 'metric-fill ' + toneOf(temp, 80, 90);
    $('s-temp').textContent = temp >= 85 ? '偏高，注意散热' : '正常范围';
  } else {
    $('v-temp').innerHTML = '—<small></small>';
    $('f-temp').style.width = '0';
    // Apple Silicon 的 SMC 不通过传统接口暴露温度，属平台限制而非故障，需说明清楚
    const isAppleSilicon = state.platform && state.platform.platform === 'darwin';
    $('s-temp').textContent = isAppleSilicon
      ? 'Apple 芯片未开放温度接口'
      : '该设备未提供温度数据';
  }

  $('cpu-now').textContent = `${cpu.usage || 0}%`;
  $('mem-now').textContent = `${mem.percent || 0}%`;
}

/* ---------------- 待处理事项 ---------------- */

function renderTodos(todos) {
  const list = $('todo-list');
  const items = todos || [];
  $('nav-badge-todo').style.display = items.length > 0 ? 'grid' : 'none';
  $('nav-badge-todo').textContent = String(items.length);
  $('todo-meta').textContent = items.length > 0 ? `${items.length} 项待处理` : '暂无待处理';

  if (items.length === 0) {
    list.innerHTML = `<div class="empty">
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="#34C759" stroke-width="1.6"/><path d="M8 12.4l2.6 2.6L16 9.4" stroke="#34C759" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>
      当前没有需要处理的问题</div>`;
    return;
  }

  list.innerHTML = items.map((t) => `
    <div class="todo" data-todo="${t.id}">
      <div class="todo-icon ${t.severity}">${t.severity === 'fail' ? '!' : t.severity === 'warn' ? '!' : 'i'}</div>
      <div class="todo-main">
        <div class="todo-title">${escapeHtml(t.title)}</div>
        <div class="todo-sub">${escapeHtml(t.attribution || t.impact || '')}</div>
        <div class="todo-chips">
          ${t.owner ? `<span class="chip owner">${escapeHtml(t.owner)}</span>` : ''}
          ${t.risk && t.risk !== '无' ? `<span class="chip">风险：${escapeHtml(t.risk)}</span>` : ''}
          <span class="chip">${escapeHtml(t.impact || '')}</span>
        </div>
      </div>
      <div class="todo-act">
        <button class="btn" data-action="${t.actionId || ''}" data-guide="${escapeHtml(t.action)}">${escapeHtml(t.actionLabel || '查看')}</button>
      </div>
    </div>`).join('');

  list.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const actionId = btn.dataset.action;
      const guide = btn.dataset.guide;
      if (actionId) {
        confirmAction(actionId);
      } else {
        showGuide(guide);
      }
    });
  });
}

/* ---------------- 确认弹层 ---------------- */

let pendingAction = null;

function confirmAction(actionId) {
  const meta = {
    A01: { name: '刷新 DNS 缓存', desc: '清除本机 DNS 解析缓存，下次访问域名时重新查询。若未以管理员身份运行，可能只部分生效。', rows: [['权限要求', '管理员'], ['影响范围', '无持久影响'], ['是否断网', '不会'], ['回滚方式', '无需回滚']] },
    A02: { name: '切换至公共 DNS', desc: '将当前网络适配器的 DNS 服务器改为公共 DNS（223.5.5.5）。', rows: [['权限要求', '管理员'], ['影响范围', '修改适配器 DNS 配置'], ['是否断网', '不会'], ['回滚方式', '支持一键恢复原配置']] },
    A03: { name: '释放并续租 IP', desc: '释放当前 IP 租约并重新向 DHCP 申请地址。', rows: [['权限要求', '管理员'], ['影响范围', '网络短暂中断'], ['是否断网', '3 至 5 秒'], ['回滚方式', '自动恢复']] },
    A07: { name: '扫描临时文件', desc: '统计临时目录可回收的空间。为避免误删，本工具只统计不清理。', rows: [['权限要求', '普通用户'], ['影响范围', '仅读取，不删除'], ['是否断网', '不会'], ['回滚方式', '无需回滚']] }
  }[actionId] || { name: '执行操作', desc: '', rows: [] };

  $('sheet-title').textContent = meta.name;
  $('sheet-desc').textContent = meta.desc;
  $('sheet-rows').innerHTML = meta.rows
    .map(([k, v]) => `<div class="sheet-row"><span>${escapeHtml(k)}</span><span>${escapeHtml(v)}</span></div>`)
    .join('');
  $('sheet-mask').classList.add('show');
  pendingAction = actionId;
}

function showGuide(text) {
  $('sheet-title').textContent = '建议操作';
  $('sheet-desc').textContent = text || '暂无具体建议';
  $('sheet-rows').innerHTML = '';
  $('sheet-mask').classList.add('show');
  $('sheet-ok').style.display = 'none';
  pendingAction = null;
}

$('sheet-cancel').addEventListener('click', () => {
  $('sheet-mask').classList.remove('show');
  $('sheet-ok').style.display = '';
  pendingAction = null;
});

$('sheet-mask').addEventListener('click', (e) => {
  if (e.target === $('sheet-mask')) {
    $('sheet-mask').classList.remove('show');
    $('sheet-ok').style.display = '';
    pendingAction = null;
  }
});

$('sheet-ok').addEventListener('click', async () => {
  const id = pendingAction;
  $('sheet-mask').classList.remove('show');
  if (!id) return;
  $('sheet-ok').style.display = '';
  toast('正在执行…', 1200);
  const r = await api.runAction(id);
  if (r.ok) {
    toast(r.message || '执行完成');
  } else {
    toast(r.message || '执行失败', 4200);
  }
});

/**
 * Promise 版确认弹层。
 *
 * 原有的 confirmAction 是「点确认就执行某个 action id」的单向流程，
 * 但清理操作需要「用户点确认后，调用方继续走异步清理并拿到结果」，
 * 因此这里单独实现一个返回 Promise<boolean> 的版本。
 * 两者共用同一个 DOM 容器，代码里靠 __sheetResolve 区分当前是哪种模式。
 */
function confirmSheet(opts) {
  return new Promise((resolve) => {
    const mask = $('sheet-mask');
    if (!mask) { resolve(window.confirm((opts && opts.desc) || '')); return; }

    const o = opts || {};
    $('sheet-title').textContent = o.title || '操作确认';
    $('sheet-desc').textContent = o.desc || '';
    $('sheet-rows').innerHTML = (o.rows || [])
      .map(([k, v]) => `<div class="sheet-row"><span>${escapeHtml(String(k))}</span><span>${escapeHtml(String(v))}</span></div>`)
      .join('');

    const okBtn = $('sheet-ok');
    okBtn.style.display = '';
    okBtn.classList.toggle('danger', !!o.danger);
    // 阻塞式流程期间不执行 pendingAction
    pendingAction = null;
    mask.classList.add('show');

    const done = (v) => {
      mask.classList.remove('show');
      okBtn.classList.remove('danger');
      // 还原 app.js 自身的 click 处理器状态
      okBtn.onclick = null;
      mask.removeEventListener('click', onMask);
      okBtn.removeEventListener('click', onOk);
      $('sheet-cancel').removeEventListener('click', onCancel);
      resolve(v);
    };
    const onOk = (e) => { e.stopImmediatePropagation(); done(true); };
    const onCancel = (e) => { e.stopImmediatePropagation(); done(false); };
    const onMask = (e) => { if (e.target === mask) done(false); };

    // 用捕获阶段抢在既有处理器之前，避免触发 runAction
    okBtn.addEventListener('click', onOk, true);
    $('sheet-cancel').addEventListener('click', onCancel, true);
    mask.addEventListener('click', onMask);
  });
}

/* ---------------- 网络层详情 ---------------- */

function renderLayerDetails() {
  const net = state.net;
  const host = $('layer-details');
  if (!net || !net.layers) {
    host.innerHTML = '<div class="empty">尚未执行探测。点击右上角「重新探测」开始六层诊断。</div>';
    return;
  }

  host.innerHTML = net.layers.map((l, i) => {
    const cls = STATUS_CLASS[l.status] || 'unknown';
    return `
    <div class="layer-detail" data-layer="${l.id}">
      <div class="ld-head">
        <div class="ld-idx">${l.id}</div>
        <div class="ld-status ${cls}"><span></span></div>
        <div>
          <div class="ld-name">${escapeHtml(l.name)} · ${STATUS_TEXT[l.status] || '未知'}</div>
          <div class="ld-reason">${escapeHtml(l.reason || '')}</div>
        </div>
        <div class="ld-time">${l.data ? '' : '未执行'}</div>
        <svg class="ld-chev" width="12" height="12" viewBox="0 0 12 12"><path d="M4.5 2.5L8 6l-3.5 3.5" stroke="currentColor" stroke-width="1.3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </div>
      <div class="ld-body">${renderLayerBody(l)}</div>
    </div>`;
  }).join('');

  host.querySelectorAll('.ld-head').forEach((h) => {
    h.addEventListener('click', () => h.parentElement.classList.toggle('open'));
  });
}

function renderLayerBody(l) {
  const d = l.data;
  if (!d) return `<div style="font-size:11.5px;color:var(--text-tertiary)">该层因前序环节失败而未执行探测。</div>`;

  const rows = [];
  const kv = (k, v) => rows.push(`<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(String(v))}</dd>`);

  if (l.id === 'L1') {
    kv('适配器', d.ifaceName || d.iface || '—');
    kv('本机 IP', d.ip4 || '—');
    kv('协商速率', d.linkSpeed ? d.linkSpeed + ' Mbps' : '—');
    kv('无线网络', d.wifi ? (d.ssid || '已连接') : '有线连接');
    if (d.wifi) kv('信号强度', d.signal !== null ? d.signal + '%' : '—');
  } else if (l.id === 'L2') {
    kv('默认网关', d.gateway || '未获取');
    kv('本机地址', d.ifaceIp || '—');
    kv('网关时延', d.ping && d.ping.avg !== null ? d.ping.avg + ' ms' : 'ICMP 无响应');
    kv('丢包率', d.ping && d.ping.loss !== null ? d.ping.loss.toFixed(0) + '%' : '—');
    if (d.arp) {
      kv('ARP 解析', d.arp.ok ? `已解析（${d.arp.mac}）` : '未能解析');
    }
    if (d.tcpProbe) {
      kv('管理端口', d.tcpProbe.ok ? `${d.tcpProbe.port} 端口可达 ${d.tcpProbe.ms}ms` : '不可达');
    }
    if (d.ping && !d.ping.ok && (d.arp && d.arp.ok)) {
      rows.push(`<dt>判定说明</dt><dd>该网关不响应 ICMP，但二层 ARP 可正常解析，说明内网链路通畅，属网关的常规安全配置</dd>`);
    }
  } else if (l.id === 'L3') {
    kv('平均解析时延', d.avgMs + ' ms');
    kv('解析一致', d.inconsistent && d.inconsistent.length ? '存在不一致：' + d.inconsistent.join('、') : '一致');
    const list = (d.results || []).map((r) =>
      `<dt>${escapeHtml(r.domain)}</dt><dd>${r.ok ? escapeHtml(r.addresses.join(', ')) + '（' + r.ms + 'ms）' : '解析失败 ' + escapeHtml(r.error || '')}</dd>`
    ).join('');
    return `<dl class="kv">${rows.join('')}${list}</dl>`;
  } else if (l.id === 'L4') {
    const nodes = d.nodes || [];
    const tbody = nodes.map((n) => `
      <tr><td>${escapeHtml(n.name)}</td><td class="mono">${escapeHtml(n.host)}</td>
      <td class="num">${n.ok ? n.avg + ' ms' : '不可达'}</td>
      <td class="num">${n.loss !== null ? n.loss.toFixed(0) + '%' : '—'}</td></tr>`).join('');
    let hopsHtml = '';
    if (d.trace && d.trace.hops && d.trace.hops.length) {
      hopsHtml = `<div class="mini-label" style="margin-top:12px">路由追踪</div>
        <div class="hops">
          <div class="hop head"><div>跳</div><div>地址</div><div>时延</div><div>归属</div></div>
          ${d.trace.hops.map((h) => `
            <div class="hop ${h.avg !== null && h.avg > 150 ? 'slow' : ''}">
              <div class="hop-n">${h.hop}</div>
              <div class="hop-ip">${escapeHtml(h.ip || '*')}</div>
              <div>${h.avg !== null ? h.avg + ' ms' : '超时'}</div>
              <div class="hop-owner">${escapeHtml(h.owner || '')}</div>
            </div>`).join('')}
        </div>`;
    }
    return `<div class="tbl-wrap">
      <table class="data">
        <thead><tr><th>节点</th><th>地址</th><th class="num">时延</th><th class="num">丢包</th></tr></thead>
        <tbody>${tbody}</tbody>
      </table></div>${hopsHtml}`;
  } else if (l.id === 'L5') {
    const rs = d.results || [];
    const tbody = rs.map((r) => `
      <tr>
        <td>${escapeHtml(r.name)}</td>
        <td class="mono">${escapeHtml(r.host)}:${r.port}</td>
        <td>${r.tcp && r.tcp.ok ? '可达' : '不可达'}</td>
        <td class="num">${r.tcp && r.tcp.ok ? r.tcp.ms + ' ms' : '—'}</td>
        <td class="num">${r.ttfb && r.ttfb.ok ? r.ttfb.ms + ' ms' : '—'}</td>
      </tr>`).join('');
    return `<div class="tbl-wrap"><table class="data">
      <thead><tr><th>服务</th><th>地址</th><th>TCP</th><th class="num">握手</th><th class="num">首字节</th></tr></thead>
      <tbody>${tbody}</tbody></table></div>`;
  } else if (l.id === 'L6') {
    const q = d.quality || {};
    kv('平均时延', q.avg !== null ? q.avg + ' ms' : '—');
    kv('抖动', q.jitter !== null ? q.jitter + ' ms' : '—');
    kv('丢包率', q.loss !== null ? q.loss + '%' : '—');
    kv('最小值 / 最大值', q.min !== undefined ? q.min + ' / ' + q.max + ' ms' : '—');
    kv('采样次数', q.samples ? q.samples.length : '—');
  }

  return `<dl class="kv">${rows.join('')}</dl>`;
}

/* ---------------- 走势图 ---------------- */

function drawSpark(svgEl, points, color) {
  const w = 300;
  const h = 54;
  const pad = 3;
  if (!points || points.length < 2) {
    svgEl.innerHTML = '';
    return;
  }
  const vals = points.map((p) => p.v);
  const max = Math.max(100, ...vals);
  const min = 0;
  const n = vals.length;
  const stepX = (w - pad * 2) / Math.max(1, n - 1);
  const coords = vals.map((v, i) => {
    const x = pad + i * stepX;
    const y = h - pad - ((v - min) / (max - min)) * (h - pad * 2);
    return [x, y];
  });

  const line = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
  const area = `${line} L${coords[coords.length - 1][0].toFixed(1)} ${h - pad} L${pad} ${h - pad} Z`;

  const gid = 'g-' + svgEl.id;
  svgEl.innerHTML = `
    <defs>
      <linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${color}" stop-opacity="0.18"/>
        <stop offset="100%" stop-color="${color}" stop-opacity="0"/>
      </linearGradient>
    </defs>
    <path d="${area}" fill="url(#${gid})"/>
    <path d="${line}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${coords[coords.length - 1][0].toFixed(1)}" cy="${coords[coords.length - 1][1].toFixed(1)}" r="2.4" fill="${color}"/>`;
}

/* ---------------- 系统页 ---------------- */

async function refreshProcesses() {
  const body = $('proc-body');
  body.innerHTML = '<tr><td colspan="4" style="color:var(--text-tertiary);text-align:center;padding:20px">正在读取…</td></tr>';
  const list = await api.getProcesses(state.procSort);
  if (!list || list.length === 0) {
    body.innerHTML = '<tr><td colspan="4" style="color:var(--text-tertiary);text-align:center;padding:20px">暂无数据</td></tr>';
    return;
  }
  body.innerHTML = list.slice(0, 25).map((p) => `
    <tr>
      <td style="max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(p.name)}</td>
      <td class="num">${p.cpu.toFixed(1)}%</td>
      <td class="num">${p.mem} MB</td>
      <td class="mono">${p.pid}</td>
    </tr>`).join('');
}

document.querySelectorAll('#proc-sort button').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('#proc-sort button').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    state.procSort = b.dataset.sort;
    refreshProcesses();
  });
});

function renderDisks(sys) {
  const disks = sys.disks || [];
  const host = $('disk-list');
  if (disks.length === 0) {
    host.innerHTML = '<div class="empty">未读取到磁盘信息</div>';
    return;
  }
  host.innerHTML = disks.map((d) => {
    const tone = toneOf(d.usePercent, 80, 90);
    const color = tone === 'fail' ? 'var(--c-red)' : tone === 'warn' ? 'var(--c-orange)' : 'var(--c-green)';
    return `
      <div style="padding:9px 0;border-bottom:1px solid var(--line)">
        <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:6px">
          <span style="font-weight:500">${escapeHtml(d.mount)}</span>
          <span style="color:var(--text-secondary);font-variant-numeric:tabular-nums">
            ${bytesToGB(d.used)} / ${bytesToGB(d.size)} GB　
            <span style="color:${color};font-weight:500">${d.usePercent}%</span>
          </span>
        </div>
        <div style="height:5px;border-radius:3px;background:rgba(0,0,0,.06);overflow:hidden">
          <div style="width:${d.usePercent}%;height:100%;border-radius:3px;background:${color};transition:width .5s ease"></div>
        </div>
      </div>`;
  }).join('');
  const sysDisk = findSystemDisk(disks);
  $('disk-meta').textContent = `${disks.length} 个分区 · ${sysDisk.mount} 剩余 ${bytesToGB(sysDisk.available)} GB`;
}

$('btn-load-conn').addEventListener('click', async () => {
  const host = $('conn-body');
  host.className = '';
  host.innerHTML = '<div class="empty">正在读取…</div>';
  const c = await api.getConnections();
  if (c.error) {
    host.innerHTML = `<div class="notice warn" style="margin:0">${escapeHtml(c.error)}。以管理员身份运行可获取完整信息。</div>`;
    return;
  }
  const rows = c.listening.slice(0, 20).map((x) => `
    <tr><td class="mono">${escapeHtml(x.local)}</td><td>监听</td><td>${escapeHtml(x.process || '—')}</td><td class="mono">${x.pid || '—'}</td></tr>`).join('');
  host.innerHTML = `
    <div class="mini-label">监听端口（共 ${c.listening.length} 项，显示前 20）</div>
    <div class="tbl-wrap"><table class="data">
      <thead><tr><th>本地地址</th><th>状态</th><th>进程</th><th>PID</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4" style="text-align:center;color:var(--text-tertiary)">无</td></tr>'}</tbody>
    </table></div>
    <div class="mini-label" style="margin-top:14px">活跃连接 ${c.established.length} 项，总连接 ${c.total} 项</div>`;
});

$('btn-refresh-proc').addEventListener('click', () => {
  refreshProcesses();
  refreshSnapshot();
});

/* ---------------- 目标服务测试 ---------------- */

$('btn-target-test').addEventListener('click', async () => {
  const host = $('target-host').value.trim();
  const port = Number($('target-port').value) || 443;
  if (!host) return toast('请输入域名或 IP');
  const out = $('target-result');
  out.innerHTML = '<div class="mini-label">正在测试…</div>';
  const r = await api.probeTarget({ host, port });
  if (!r.ok) {
    out.innerHTML = `<div class="notice warn">${escapeHtml(r.message)}</div>`;
    return;
  }
  const ok = r.tcp && r.tcp.ok;
  out.innerHTML = `
    <div class="notice ${ok ? 'safe' : 'warn'}" style="margin-bottom:10px">
      ${ok ? `端口 ${port} 可达，TCP 握手 ${r.tcp.ms} ms` : `端口 ${port} 不可达：${escapeHtml(r.tcp.error || '连接失败')}`}
      ${ok ? '。若其他服务正常，说明问题仅在该服务侧。' : '。若其他服务正常，说明不是网络问题。'}
    </div>
    ${ok ? `<dl class="kv">
      <dt>TCP 握手</dt><dd>${r.tcp.ms} ms</dd>
      <dt>TLS 版本</dt><dd>${r.tls && r.tls.ok ? escapeHtml(r.tls.protocol || '—') : '—'}</dd>
      <dt>证书颁发者</dt><dd>${r.tls && r.tls.issuer ? escapeHtml(r.tls.issuer) : '—'}</dd>
      <dt>证书有效期</dt><dd>${r.tls && r.tls.validTo ? escapeHtml(r.tls.validTo) : '—'}</dd>
      <dt>HTTP 首字节</dt><dd>${r.ttfb && r.ttfb.ok ? r.ttfb.ms + ' ms' : '—'}</dd>
    </dl>` : ''}`;
});

/* ---------------- 摘要 ---------------- */

async function refreshSummary() {
  const r = await api.copySummary();
  if (r && r.text) {
    $('summary-preview').textContent = r.text;
  }
}

$('btn-refresh-summary').addEventListener('click', refreshSummary);

$('btn-copy-summary').addEventListener('click', async () => {
  await api.copySummary();
  toast('问题摘要已复制到剪贴板');
});

$('btn-export').addEventListener('click', doExport);
$('btn-export-json').addEventListener('click', doExport);

async function doExport() {
  toast('正在生成诊断包…', 1400);
  const r = await api.exportPackage();
  if (r.ok) toast('诊断包已保存：' + r.path, 4200);
  else if (!r.canceled) toast('导出失败：' + (r.message || '未知错误'), 4000);
}

$('btn-export-pdf').addEventListener('click', async () => {
  toast('正在生成报告…', 1600);
  const r = await api.exportPdf();
  if (r.ok) toast('报告已保存：' + r.path, 4200);
  else if (!r.canceled) toast('导出失败：' + (r.message || '未知错误'), 4000);
});

/* ---------------- 设备信息 ---------------- */

function renderDeviceInfo() {
  const sys = state.snapshot;
  if (!sys) return;
  const os = sys.os || {};
  const cpu = sys.cpu || {};
  $('device-info').innerHTML = `
    <dt>主机名</dt><dd>${escapeHtml(os.hostname || '—')}</dd>
    <dt>操作系统</dt><dd>${escapeHtml(os.displayName || ((os.distro || '') + ' ' + (os.release || '')).trim())}</dd>
    <dt>处理器</dt><dd>${escapeHtml(cpu.model || '—')}</dd>
    <dt>核心数</dt><dd>${cpu.cores || '—'} 核</dd>
    <dt>内存</dt><dd>${bytesToGB(sys.mem.total)} GB</dd>
    <dt>已运行</dt><dd>${escapeHtml(state.evaluation?.uptimeText || '—')}</dd>`;
  $('tb-device').textContent = os.hostname ? '· ' + os.hostname : '';
}

/* ---------------- 探测流程 ---------------- */

let probing = false;

async function runDiagnose() {
  if (probing) return;
  probing = true;
  state.probeRunning = true;
  const btn = $('btn-diagnose');
  const label = $('diag-label');
  btn.disabled = true;
  label.innerHTML = '<span class="spin"></span> 诊断中';
  $('foot-dot').className = 'dot warn pulse';
  $('foot-text').textContent = '正在逐层探测…';
  $('net-meta').textContent = '逐跳探测中…';

  const t0 = Date.now();
  const r = await api.runProbe();

  probing = false;
  state.probeRunning = false;
  btn.disabled = false;
  label.textContent = '一键全面诊断';

  if (!r.ok) {
    toast('探测失败：' + (r.message || '未知错误'), 4200);
    $('foot-text').textContent = '探测失败';
    return;
  }

  state.net = r.result;
  state.evaluation = r.evaluation;
  renderLayers(r.result.layers);
  renderHealth(r.evaluation);
  renderTodos(r.evaluation.todos);
  renderLayerDetails();
  $('net-duration').textContent = `耗时 ${(r.result.durationMs / 1000).toFixed(1)}s`;
  $('net-meta').textContent = '逐跳探测 · 点击任一层查看依据';
  updateFoot();
  toast(`诊断完成，耗时 ${(r.result.durationMs / 1000).toFixed(1)} 秒`);
}

$('btn-diagnose').addEventListener('click', runDiagnose);
$('btn-probe-again').addEventListener('click', runDiagnose);

/* ---------------- 快照刷新 ---------------- */

async function refreshSnapshot() {
  const data = await api.getSnapshot();
  if (!data || !data.snapshot) return;
  state.snapshot = data.snapshot;
  state.history = data.history || state.history;
  state.evaluation = data.evaluation || state.evaluation;
  if (data.net) state.net = data.net;

  renderMetrics(state.snapshot);
  if (state.evaluation) {
    renderHealth(state.evaluation);
    renderTodos(state.evaluation.todos);
  }
  if (state.net) renderLayers(state.net.layers);
  renderDisks(state.snapshot);
  drawSpark($('spark-cpu'), state.history.cpu, '#0071E3');
  drawSpark($('spark-mem'), state.history.mem, '#30B0C7');
  updateFoot();

  const osName = state.snapshot.os
    ? (state.snapshot.os.displayName || `${state.snapshot.os.distro || ''} ${state.snapshot.os.release || ''}`.trim())
    : '';
  $('ov-desc').textContent = `${osName} · 已运行 ${state.evaluation?.uptimeText || '—'}`;
  $('sys-desc').textContent = `${state.snapshot.procCount || 0} 个进程运行中`;
  if (state.page === 'settings') renderDeviceInfo();
}

function updateFoot() {
  const ev = state.evaluation;
  if (!ev) return;
  const dot = $('foot-dot');
  dot.className = 'dot ' + (ev.tone === 'ok' ? '' : ev.tone);
  $('foot-text').textContent = `健康度 ${ev.score} · ${ev.grade}`;
}

/* ---------------- 事件订阅 ---------------- */

/**
 * 合并增量快照。
 * 主进程现在只推「本次变化的部分」（见 main.js 的 applicability 裁剪），
 * 因此这里必须做深合并，而不是整体替换 —— 否则每次 fast 推送会把
 * disks / processes / netifaces 全部抹掉，界面出现大片空白。
 */
function mergeSnapshot(part) {
  if (!part) return;
  if (!state.snapshot) {
    state.snapshot = part;
    return;
  }
  const s = state.snapshot;
  for (const key of Object.keys(part)) {
    const v = part[key];
    if (v === null || v === undefined) continue;
    if (key === 'cpu' && typeof v === 'object') {
      // cpu 是嵌套对象：fast 只带来 usage/coreLoads，不能覆盖 temp/model 等静态字段
      s.cpu = Object.assign({}, s.cpu, v);
    } else if (key === 'mem' && typeof v === 'object') {
      s.mem = Object.assign({}, s.mem, v);
    } else {
      s[key] = v;
    }
  }
}

api.onSnapshot((payload) => {
  if (!payload) return;
  if (payload.evaluation) {
    state.evaluation = payload.evaluation;
    renderHealth(state.evaluation);
    renderTodos(state.evaluation.todos);
    updateFoot();
  }
  if (!payload.snapshot && !payload.history) return;
  mergeSnapshot(payload.snapshot);
  if (payload.history) state.history = payload.history;
  if (!state.snapshot) return;

  // 只在总览页重绘指标卡，其他页面的指标卡不可见，没必要每 3 秒动一次 DOM
  if (state.page === 'overview') {
    renderMetrics(state.snapshot);
    drawSpark($('spark-cpu'), state.history.cpu || [], '#0071E3');
    drawSpark($('spark-mem'), state.history.mem || [], '#30B0C7');
  }

  // 网络页的实时速率
  if (state.page === 'network') {
    renderRates();
  }

  if (state.page === 'system') {
    renderDisks(state.snapshot);
    renderCores();
    if (state.snapshot.mem && state.snapshot.mem.slots) renderMemory();
    const desc = $('sys-desc');
    if (desc) desc.textContent = `${state.snapshot.procCount || 0} 个进程运行中`;
  }
});

/** 实时速率渲染 */
function renderRates() {
  const net = state.snapshot && state.snapshot.net;
  if (!net) return;
  $('rate-down').textContent = fmtRate(net.rx);
  $('rate-up').textContent = fmtRate(net.tx);
  $('rate-meta').textContent = net.interface ? net.interface : '—';
  drawDualSpark(
    $('spark-rate'),
    state.history.netRx || [],
    state.history.netTx || [],
    '#0071E3',
    '#30B0C7'
  );
}

/** 双线走势图（下行/上行同轴） */
function drawDualSpark(svgEl, downPoints, upPoints, colorDown, colorUp) {
  const W = 300;
  const H = 54;
  const pad = 3;
  const n = Math.max(downPoints.length, upPoints.length);
  if (n < 2) {
    svgEl.innerHTML = '';
    return;
  }
  const allVals = downPoints.concat(upPoints).map((p) => p.v);
  const max = Math.max(1024, ...allVals);
  const stepX = (W - pad * 2) / Math.max(1, n - 1);

  const toPath = (points, color) => {
    if (points.length < 2) return '';
    const coords = points.map((p, i) => {
      const x = pad + i * stepX;
      const y = H - pad - (p.v / max) * (H - pad * 2);
      return [x, y];
    });
    const line = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
    const area = `${line} L${coords[coords.length - 1][0].toFixed(1)} ${H - pad} L${pad} ${H - pad} Z`;
    const gid = 'gd-' + Math.random().toString(36).slice(2, 7);
    return `
      <defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${color}" stop-opacity="0.16"/>
        <stop offset="100%" stop-color="${color}" stop-opacity="0"/>
      </linearGradient></defs>
      <path d="${area}" fill="url(#${gid})"/>
      <path d="${line}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linejoin="round"/>`;
  };

  svgEl.innerHTML = toPath(downPoints, colorDown) + toPath(upPoints, colorUp);
}

api.onProbeProgress((payload) => {
  if (!payload || !payload.layers) return;
  renderLayers(payload.layers);
  const l = payload.layer;
  $('net-meta').textContent = `正在探测 ${l.name}…`;
});

/* 托盘触发诊断 */
window.addEventListener('tray:diagnose', () => runDiagnose());

/* ---------------- 窗口按钮 ---------------- */

$('btn-min').addEventListener('click', () => api.minimize());
$('btn-max').addEventListener('click', () => api.maximize());
$('btn-close').addEventListener('click', () => api.close());

/* ---------------- 启动 ---------------- */

(async function boot() {
  // 先应用平台样式，避免首屏出现 Windows 按钮又消失的闪动
  try {
    const plat = await api.getPlatform();
    if (plat && plat.isMac) {
      document.body.classList.add('plat-mac');
    }
    if (plat) {
      document.body.dataset.platform = plat.platform;
      state.platform = plat;
      // 版本号取自应用实际版本，避免与 package.json 不一致
      if (plat.version) {
        $('foot-version').textContent = 'v' + plat.version;
        // 设置页关于信息也保持同一来源
        const about = $('about-version');
        if (about) about.textContent = plat.version;
      }
    }
  } catch (e) {
    /* 平台信息不可用时按默认样式渲染 */
  }

  await api.startCollector();
  await refreshSnapshot();

  // 新模块初始化：语言、壁纸、清理页、一键加速
  // AutoText 必须先起观察器，否则 initSettingsModules 之后刷新的指标文案抓不到
  if (window.AutoText) window.AutoText.init();
  initSettingsModules();
  if (window.CleanPage) window.CleanPage.init();
  if (window.InspectorPage) window.InspectorPage.init();
  initBoost();

  // 首屏自动跑一次探测，但延迟以免抢占首屏绘制
  setTimeout(runDiagnose, 900);
})();

/* ==========================================================
   设置：语言与壁纸
   ========================================================== */

const SETTINGS_KEY = 'opslens.settings';

function readSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? JSON.parse(raw) || {} : {};
  } catch (e) {
    return {};
  }
}

function writeSettings(patch) {
  const next = Object.assign(readSettings(), patch || {});
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  } catch (e) { /* 容量不足时忽略，本次会话内仍生效 */ }
  return next;
}

function applyDark(on) {
  document.body.classList.toggle('dark', !!on);
  // 壁纸的清晰度/遮罩按模式区分，切换后要重绘
  if (window.Wallpaper) window.Wallpaper.render();
}

function initSettingsModules() {
  /* ---------- 语言 ---------- */
  const langRow = $('lang-row');
  const settings = readSettings();

  // 未指定语言时跟随系统；系统语言超出支持范围则用简体中文
  let lang = settings.lang;
  if (!lang) {
    const sys = (navigator.language || 'zh-CN').toLowerCase();
    if (sys.startsWith('zh-tw') || sys.startsWith('zh-hk') || sys.startsWith('zh-hant')) lang = 'zh-TW';
    else if (sys.startsWith('zh')) lang = 'zh-CN';
    else if (sys.startsWith('en')) lang = 'en';
    else if (sys.startsWith('ko')) lang = 'ko';
    else if (sys.startsWith('ja')) lang = 'ja';
    else lang = 'zh-CN';
  }

  const setLang = (l) => {
    if (window.I18N) window.I18N.setLang(l);
    if (langRow) {
      langRow.querySelectorAll('.seg').forEach((b) => {
        b.classList.toggle('active', b.dataset.lang === l);
      });
    }
    writeSettings({ lang: l });
  };

  if (langRow) {
    langRow.addEventListener('click', (e) => {
      const b = e.target.closest('.seg');
      if (b && b.dataset.lang) setLang(b.dataset.lang);
    });
  }
  // 必须在首屏渲染前应用，避免中文闪一下再变英文
  setLang(lang);

  /* ---------- 深色模式 ---------- */
  const modeRow = $('mode-row');
  let dark = typeof settings.dark === 'boolean'
    ? settings.dark
    : !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  applyDark(dark);

  if (modeRow) {
    modeRow.addEventListener('click', (e) => {
      const b = e.target.closest('.seg');
      if (!b || !b.dataset.mode) return;
      dark = b.dataset.mode === 'dark';
      applyDark(dark);
      modeRow.querySelectorAll('.seg').forEach((x) => x.classList.toggle('active', x === b));
      writeSettings({ dark });
    });
    modeRow.querySelectorAll('.seg').forEach((x) => {
      x.classList.toggle('active', (x.dataset.mode === 'dark') === dark);
    });
  }

  /* ---------- 壁纸 ---------- */
  if (window.Wallpaper) window.Wallpaper.init();
  initWallpaperUi();
}

/** 设置页只刷新那些会随外部状态变化的值（设备信息、壁纸、语言高亮） */
function syncSettingsUi() {
  const w = window.Wallpaper;
  if (w) {
    const s = w.state;
    const pv = $('wp-preview');
    const empty = $('wp-empty');
    if (pv) {
      if (s.src) {
        pv.style.backgroundImage = `url("${s.src}")`;
        pv.classList.add('has-image');
        if (empty) empty.style.display = 'none';
      } else {
        pv.style.backgroundImage = '';
        pv.classList.remove('has-image');
        if (empty) empty.style.display = '';
      }
    }
    const fitRow = $('wp-fit-row');
    if (fitRow) fitRow.querySelectorAll('.seg').forEach((b) => b.classList.toggle('active', b.dataset.fit === s.fit));

    const pairs = [
      ['wp-clarity-light', s.clarity.light], ['wp-clarity-dark', s.clarity.dark],
      ['wp-veil-light', s.veil.light], ['wp-veil-dark', s.veil.dark]
    ];
    for (const [id, val] of pairs) {
      const inp = $(id);
      const lab = $(id + '-val');
      if (inp) inp.value = String(Math.round((val || 0) * 100));
      if (lab) lab.textContent = Math.round((val || 0) * 100) + '%';
    }
  }

  const langRow = $('lang-row');
  if (langRow && window.I18N) {
    const cur = window.I18N.getLang();
    langRow.querySelectorAll('.seg').forEach((b) => b.classList.toggle('active', b.dataset.lang === cur));
  }

  // 颜色模式的高亮必须跟随 body 的真实状态，
  // 否则壁纸/主题被其它逻辑切换后，按钮仍停在旧选项上，看起来像没生效。
  const modeRow = $('mode-row');
  if (modeRow) {
    const isDark = document.body.classList.contains('dark');
    modeRow.querySelectorAll('.seg').forEach((b) => {
      b.classList.toggle('active', (b.dataset.mode === 'dark') === isDark);
    });
  }
}

function initWallpaperUi() {
  const w = window.Wallpaper;
  if (!w) return;

  const choose = $('wp-choose');
  if (choose) {
    choose.addEventListener('click', () => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = 'image/png,image/jpeg,image/webp,image/gif,image/bmp';
      inp.addEventListener('change', async () => {
        const f = inp.files && inp.files[0];
        if (!f) return;
        try {
          await w.setFromFile(f);
          syncSettingsUi();
          toast('壁纸已应用');
        } catch (e) {
          toast('图片读取失败：' + e.message, 'error');
        }
      });
      inp.click();
    });
  }

  const clearBtn = $('wp-clear');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      w.clear();
      syncSettingsUi();
      toast('壁纸已清除');
    });
  }

  const fitRow = $('wp-fit-row');
  if (fitRow) {
    fitRow.addEventListener('click', (e) => {
      const b = e.target.closest('.seg');
      if (!b || !b.dataset.fit) return;
      w.setFit(b.dataset.fit);
      syncSettingsUi();
    });
  }

  // 四个滑块：浅/深两套清晰度 + 两套遮罩
  const sliders = [
    ['wp-clarity-light', (v) => w.setClarity('light', v)],
    ['wp-clarity-dark', (v) => w.setClarity('dark', v)],
    ['wp-veil-light', (v) => w.setVeil('light', v)],
    ['wp-veil-dark', (v) => w.setVeil('dark', v)]
  ];
  for (const [id, apply] of sliders) {
    const inp = $(id);
    if (!inp) continue;
    inp.addEventListener('input', () => {
      const v = Number(inp.value) / 100;
      apply(v);
      const lab = $(id + '-val');
      if (lab) lab.textContent = Math.round(v * 100) + '%';
    });
  }

  syncSettingsUi();
}

/* ==========================================================
   一键加速
   ========================================================== */

let boostResult = null;

function initBoost() {
  const btn = $('btn-boost');
  if (!btn) return;

  btn.addEventListener('click', async () => {
    const label = $('boost-label');
    if (btn.disabled) return;
    btn.disabled = true;
    if (label) label.textContent = '扫描中…';
    try {
      const r = await api.scanBoost();
      boostResult = r;
      renderBoost(r);
    } catch (e) {
      toast('加速扫描失败：' + e.message, 'error');
    } finally {
      btn.disabled = false;
      if (label) label.textContent = window.I18N ? window.I18N.t('一键加速') : '一键加速';
    }
  });

  const review = $('boost-review');
  if (review) {
    review.addEventListener('click', () => {
      switchPage('clean');
      if (window.CleanPage) window.CleanPage.selectMod('junk');
    });
  }

  const runBtn = $('boost-run');
  if (runBtn) {
    runBtn.addEventListener('click', async () => {
      if (!boostResult) return;
      const items = (boostResult.safeItems || []).concat(boostResult.cautionItems || []);
      if (!items.length) { toast('没有可释放的项目'); return; }

      const total = items.reduce((s, x) => s + (x.size || 0), 0);
      const ok = await confirmSheet({
        title: '一键加速',
        desc: '将清理 ' + items.length + ' 项安全缓存与日志，预计释放 '
          + fmtBytes(total) + '。文件优先移入回收站。',
        rows: [
          ['项目数', String(items.length)],
          ['预计释放', fmtBytes(total)],
          ['需确认项', String((boostResult.cautionItems || []).length)]
        ]
      });
      if (!ok) return;

      runBtn.disabled = true;
      runBtn.textContent = '清理中…';
      try {
        const res = await api.cleanItems({
          ids: items.map((x) => x.id || x.path),
          catalog: items,
          dryRun: false
        });
        if (res && res.ok === false) {
          toast('清理失败：' + (res.message || res.reason), 'error');
        } else {
          toast('已释放 ' + (res.freedText || fmtBytes(total)), 'ok');
          boostResult = null;
          $('boost-bar').hidden = true;
        }
      } catch (e) {
        toast('清理出错：' + e.message, 'error');
      } finally {
        runBtn.disabled = false;
        runBtn.textContent = '立即清理';
      }
    });
  }
}

function renderBoost(r) {
  const bar = $('boost-bar');
  const title = $('boost-title');
  const sub = $('boost-sub');
  if (!bar || !r) return;

  const safe = r.safeItems || [];
  const caution = r.cautionItems || [];
  const total = (r.safeTotal || 0) + (r.cautionTotal || 0);

  if (!total) {
    toast('当前没有可释放的空间，状态良好');
    bar.hidden = true;
    return;
  }

  bar.hidden = false;
  if (title) title.textContent = '可释放 ' + fmtBytes(total);
  if (sub) {
    sub.textContent = `安全项 ${safe.length} 个（${fmtBytes(r.safeTotal || 0)}）`
      + (caution.length ? ` · 需确认 ${caution.length} 个（${fmtBytes(r.cautionTotal || 0)}）` : '');
  }
}

/* ==========================================================
   CPU 各核心 / 内存插槽
   ========================================================== */

function renderCores() {
  const sys = state.snapshot;
  if (!sys || !sys.cpu) return;
  const loads = sys.cpu.coreLoads || [];
  const host = $('core-grid');

  if (loads.length === 0) {
    host.innerHTML = '<div class="empty" style="grid-column:1/-1;padding:18px">该设备未提供各核心数据</div>';
    return;
  }

  const busy = loads.filter((c) => c.load >= 70).length;
  const idle = loads.filter((c) => c.load < 20).length;
  $('core-meta').textContent = `${loads.length} 个逻辑核 · 高负载 ${busy} 个 · 空闲 ${idle} 个`;

  host.innerHTML = loads.map((c) => {
    const tone = c.load >= 90 ? 'fail' : c.load >= 70 ? 'warn' : '';
    return `
      <div class="core-cell">
        <div class="core-name">CPU ${c.index}</div>
        <div class="core-val">${c.load}<span style="font-size:9px;font-weight:400;color:var(--text-tertiary)">%</span></div>
        <div class="core-bar"><div class="core-bar-fill ${tone}" style="width:${Math.min(100, c.load)}%"></div></div>
      </div>`;
  }).join('');
}

function renderMemory() {
  const sys = state.snapshot;
  if (!sys || !sys.mem) return;
  const mem = sys.mem;
  const usedGB = bytesToGB(mem.used);
  const totalGB = bytesToGB(mem.total);
  const slots = mem.slots || [];

  $('mem-meta').textContent = slots.length
    ? `${mem.slotCount}/${mem.slotTotal} 个插槽已用 · 共 ${totalGB} GB`
    : `共 ${totalGB} GB`;

  const barHtml = `
    <div class="mem-bar-row">
      <span class="mem-bar-label">已用 ${usedGB} GB</span>
      <div class="mem-bar-track">
        <div class="mem-bar-fill ${mem.percent >= 90 ? 'fail' : mem.percent >= 80 ? 'warn' : ''}"
             style="width:${Math.min(100, mem.percent)}%;background:${mem.percent >= 90 ? 'var(--c-red)' : mem.percent >= 80 ? 'var(--c-orange)' : 'var(--c-blue)'}"></div>
      </div>
      <span class="mem-bar-label">${mem.percent}%</span>
    </div>`;

  let slotsHtml = '';
  if (slots.length > 0) {
    const cells = slots.map((s) => {
      if (!s.size) {
        return `
          <div class="slot empty-slot">
            <div class="slot-head"><span class="slot-name">${escapeHtml(s.bank)}</span><span class="slot-size">空</span></div>
            <div class="slot-specs">未安装内存条，可扩展</div>
          </div>`;
      }
      return `
        <div class="slot">
          <div class="slot-head">
            <span class="slot-name">${escapeHtml(s.bank)}</span>
            <span class="slot-size">${s.sizeGB} GB</span>
          </div>
          <div class="slot-specs">
            ${escapeHtml(s.type || '—')}${s.clockSpeed ? ' · ' + s.clockSpeed + ' MT/s' : ''}<br>
            ${escapeHtml(s.manufacturer || '未知厂商')} · ${escapeHtml(s.formFactor || '—')}
            ${s.voltageConfigured ? '<br>' + s.voltageConfigured + ' V' : ''}
          </div>
        </div>`;
    }).join('');
    slotsHtml = `<div class="slot-grid">${cells}</div>`;
  } else {
    slotsHtml = '<div class="note" style="font-size:11px;color:var(--text-tertiary)">该设备未提供内存插槽信息（部分虚拟机与 ARM 设备不支持）</div>';
  }

  $('mem-detail').innerHTML = barHtml + slotsHtml;
}

/* ==========================================================
   网络：实时速率 / 无线质量 / 射频 / 频谱 / 日志
   ========================================================== */

/** 格式化速率 */
function fmtRate(bytesPerSec) {
  if (!bytesPerSec || bytesPerSec < 1) return '0 B/s';
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let v = bytesPerSec;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

let wifiData = null;
let spectrumData = null;
let currentBand = '2.4';
let spectrumSize = 'large'; // normal | large，影响频谱图 viewBox 高度

/** 拉取并渲染 Wi-Fi 相关区块 */
async function loadWifiBlock() {
  const [wifiRes, diagRes] = await Promise.all([api.getWifi(), api.diagnoseWifi()]);
  if (wifiRes && wifiRes.ok) {
    wifiData = wifiRes.info;
    renderRfGrid(wifiData);
  } else {
    renderRfEmpty('未能读取无线信息（可能使用有线网络）');
  }

  if (diagRes && diagRes.ok) {
    renderWifiQuality(diagRes);
    renderWifiIssues(diagRes);
  }
}

function renderRfEmpty(msg) {
  $('rf-grid').innerHTML = `<div class="empty" style="grid-column:1/-1;padding:20px">${escapeHtml(msg)}</div>`;
  $('rf-meta').textContent = '—';
  $('wifi-score').textContent = '—';
  $('wifi-score').className = 'wifi-score';
  $('wifi-grade').textContent = '未连接';
  $('wifi-summary').textContent = msg;
  $('wifi-factors').innerHTML = '';
}

/** 射频信息网格：信号/噪音/信噪比/信道/信道宽度/频段/协议/协商速率 */
function renderRfGrid(info) {
  if (!info || !info.connected) {
    return renderRfEmpty('当前未连接无线网络');
  }
  // macOS 未授予定位权限时 SSID 会被系统脱敏
  if (info.redacted && !info.ssid) {
    return renderRfEmpty('macOS 已隐藏 WiFi 名称：请在「系统设置 → 隐私与安全性 → 定位服务」中授权 OpsLens 后重试');
  }

  $('rf-meta').textContent = `${info.ssid || '未知'} · ${info.interface || '无线网卡'}`;

  const sigTone = info.signal >= -60 ? '' : info.signal >= -70 ? 'warn' : 'fail';
  const sigColor = sigTone === 'fail' ? 'var(--c-red)' : sigTone === 'warn' ? 'var(--c-orange)' : 'var(--c-green)';
  // 信号强度映射到 0-100%（-100 → 0，-40 → 100）
  const sigPct = Math.max(0, Math.min(100, ((info.signal + 100) / 60) * 100));

  const snrTone = info.snr >= 30 ? '' : info.snr >= 25 ? 'warn' : 'fail';
  const snrColor = snrTone === 'fail' ? 'var(--c-red)' : snrTone === 'warn' ? 'var(--c-orange)' : 'var(--c-green)';

  const bandText = { '2.4': '2.4 GHz', '5': '5 GHz', '6': '6 GHz' }[info.band] || '—';

  const cells = [
    {
      label: '信号强度',
      value: info.signal !== null ? `${info.signal}<small>dBm</small>` : '—',
      hint: info.signal >= -50 ? '很强' : info.signal >= -60 ? '良好' : info.signal >= -70 ? '一般' : '偏弱',
      bar: { pct: sigPct, color: sigColor }
    },
    {
      label: '噪音',
      value: info.noise !== null ? `${info.noise}<small>dBm</small>` : '—',
      hint: '底噪基准'
    },
    {
      label: '信噪比',
      value: info.snr !== null ? `${info.snr}<small>dB</small>` : '—',
      hint: info.snr >= 40 ? '优秀' : info.snr >= 30 ? '良好' : info.snr >= 25 ? '一般' : '较差',
      bar: { pct: Math.max(0, Math.min(100, (info.snr / 50) * 100)), color: snrColor }
    },
    {
      label: '信道',
      value: info.channel !== null ? String(info.channel) : '—',
      hint: info.frequency ? `${info.frequency} MHz` : '—'
    },
    {
      label: '信道宽度',
      value: info.channelWidth ? `${info.channelWidth}<small>MHz</small>` : '—',
      hint: info.channelWidthEstimated ? '推断值' : '实测'
    },
    {
      label: '频段 (Band)',
      value: bandText,
      hint: info.frequency ? `中心 ${info.frequency} MHz` : '—'
    },
    {
      label: '协议',
      value: info.protocol || '—',
      hint: info.security ? '安全已启用' : '—'
    },
    {
      label: '协商速率',
      value: info.txRate ? `${info.txRate}<small>Mbps</small>` : '—',
      hint: info.rxRate ? `接收 ${info.rxRate} Mbps` : '发送速率'
    },
    {
      label: 'BSSID',
      value: info.bssid ? info.bssid.replace(/:/g, ':').slice(0, 17) : '—',
      mono: true,
      hint: 'AP 物理地址'
    },
    {
      label: '安全类型',
      value: (info.security || '—').split('/')[0].trim(),
      hint: (info.security || '').split('/')[1] ? (info.security || '').split('/')[1].trim() : '加密方式'
    },
    {
      label: '信道利用率',
      value: info.utilization !== null && info.utilization !== undefined ? `${info.utilization}<small>%</small>` : '—',
      hint: info.utilizationEstimated ? '推断值' : '实测',
      bar: info.utilization !== null && info.utilization !== undefined
        ? { pct: info.utilization, color: info.utilization >= 70 ? 'var(--c-red)' : info.utilization >= 45 ? 'var(--c-orange)' : 'var(--c-green)' }
        : null
    },
    {
      label: '周边 AP',
      value: info.nearbyCount !== null && info.nearbyCount !== undefined ? `${info.nearbyCount}<small>个</small>` : '—',
      hint: '同频可见'
    }
  ];

  $('rf-grid').innerHTML = cells.map((c) => `
    <div class="rf-cell">
      <div class="rf-label">${escapeHtml(c.label)}</div>
      <div class="rf-value${c.mono ? ' mono' : ''}">${c.value}</div>
      ${c.hint ? `<div class="rf-hint">${escapeHtml(c.hint)}</div>` : ''}
      ${c.bar ? `<div class="rf-bar"><div class="rf-bar-fill" style="width:${c.bar.pct}%;background:${c.bar.color}"></div></div>` : ''}
    </div>`).join('');
}

/** 无线质量评分与因子 */
function renderWifiQuality(diag) {
  const scoreEl = $('wifi-score');
  const gradeEl = $('wifi-grade');
  const sumEl = $('wifi-summary');

  if (!diag.connected) {
    scoreEl.textContent = '—';
    scoreEl.className = 'wifi-score';
    gradeEl.textContent = '未连接';
    sumEl.textContent = diag.summary || '当前未连接无线网络';
    $('wifi-factors').innerHTML = '';
    return;
  }

  scoreEl.textContent = diag.score !== null ? String(diag.score) : '—';
  scoreEl.className = 'wifi-score ' + (diag.tone || '');
  gradeEl.textContent = `无线质量 ${diag.grade}`;
  sumEl.textContent = diag.summary || '';
  $('wifi-meta').textContent = diag.info && diag.info.ssid ? diag.info.ssid : '—';

  const parts = diag.parts || [];
  $('wifi-factors').innerHTML = parts.map((p) => {
    const tone = p.value >= 70 ? '' : p.value >= 45 ? 'warn' : 'fail';
    return `
      <div class="factor">
        <span>${escapeHtml(p.label)}</span>
        <div class="factor-track"><div class="factor-fill ${tone}" style="width:${Math.max(2, p.value)}%"></div></div>
        <span class="factor-val">${Math.round(p.value)}</span>
      </div>`;
  }).join('');
}

/** 异常分析列表 */
function renderWifiIssues(diag) {
  const host = $('wifi-issues');
  const issues = diag.issues || [];

  if (issues.length === 0) {
    $('issue-meta').textContent = '未发现异常';
    host.innerHTML = `<div class="empty" style="padding:20px">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="#34C759" stroke-width="1.6"/><path d="M8 12.4l2.6 2.6L16 9.4" stroke="#34C759" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>
      无线质量良好，未发现需要处理的问题</div>`;
    return;
  }

  const serious = issues.filter((i) => i.severity === 'fail' || i.severity === 'warn').length;
  $('issue-meta').textContent = serious > 0 ? `${serious} 项需关注` : '仅供参考';

  host.innerHTML = issues.map((i) => `
    <div class="issue-item">
      <div class="issue-dot ${i.severity}">${i.severity === 'info' ? 'i' : '!'}</div>
      <div>
        <div class="issue-title">${escapeHtml(i.title)}</div>
        ${i.detail ? `<div class="issue-detail">${escapeHtml(i.detail)}</div>` : ''}
        ${i.advice ? `<div class="issue-advice">建议：${escapeHtml(i.advice)}</div>` : ''}
      </div>
    </div>`).join('');
}

/** 频谱扫描 */
async function scanSpectrum() {
  const btn = $('btn-scan-spectrum');
  btn.disabled = true;
  btn.textContent = '扫描中…';
  try {
    const r = await api.getSpectrum();
    if (r && r.ok) {
      spectrumData = r;
      renderSpectrum();
      if (r.total === 0) {
        const macHint = r.platform === 'darwin'
          ? '<br><span style="color:var(--c-blue)">macOS 14.4 起扫描周边网络需授权：系统设置 → 隐私与安全性 → 定位服务 → 勾选 OpsLens</span>'
          : '';
        $('spectrum-wrap').innerHTML = `<div class="empty" style="padding:26px">
          未扫描到周边 AP${macHint}</div>`;
      }
    } else {
      toast('频谱扫描失败：' + ((r && r.message) || '未知错误'));
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '扫描频谱';
  }
}

/** 渲染频谱柱状图 */
/**
 * 频谱渲染（专业频谱仪风格）
 *
 * 与柱状图的区别：真实射频能量在频域上是连续分布，单个 AP 占用约 20MHz
 * 并呈钟形衰减。因此每个 AP 画成一条高斯弧线，叠加后得到总能量包络，
 * 这才能看出"邻频重叠干扰"——柱状图会把相邻信道画成互不相干的两根柱子，
 * 完全掩盖了重叠事实。
 */
function renderSpectrum() {
  const host = $('spectrum-wrap');
  if (!spectrumData || !spectrumData.channels || spectrumData.channels.length === 0) {
    host.innerHTML = '<div class="empty" style="padding:26px">未扫描到该频段的 AP</div>';
    return;
  }

  const bandChannels = spectrumData.channels.filter((c) => c.band === currentBand);
  if (bandChannels.length === 0) {
    // 当前频段无数据时自动回退，避免用户面对空白图却不知原因
    const available = [...new Set(spectrumData.channels.map((c) => c.band))];
    if (available.length > 0 && !available.includes(currentBand)) {
      currentBand = available.includes('2.4') ? '2.4' : available[0];
      document.querySelectorAll('#band-switch button').forEach((b) => {
        b.classList.toggle('active', b.dataset.band === currentBand);
      });
      return renderSpectrum();
    }
    const macNote = spectrumData.platform === 'darwin'
      ? '（macOS 需在「系统设置 → 隐私与安全性 → 定位服务」中授权后才能扫描周边网络）'
      : '';
    host.innerHTML = `<div class="empty" style="padding:26px">${currentBand} GHz 频段未发现 AP${macNote}</div>`;
    return;
  }

  // 该频段的所有 AP（优先用原始 AP 列表，才能画出每个 AP 的独立弧线）
  const allAps = (spectrumData.aps || []).filter((a) => a.band === currentBand && a.channel);
  const totalAps = (spectrumData.aps || []).length;

  // 横轴范围（按频率，单位 MHz）
  let freqMin;
  let freqMax;
  if (currentBand === '2.4') {
    freqMin = 2400;
    freqMax = 2484;
  } else if (currentBand === '5') {
    const freqs = allAps.map((a) => a.frequency).filter(Boolean);
    freqMin = Math.min(...freqs) - 30;
    freqMax = Math.max(...freqs) + 30;
  } else {
    const freqs = allAps.map((a) => a.frequency).filter(Boolean);
    freqMin = freqs.length ? Math.min(...freqs) - 30 : 5945;
    freqMax = freqs.length ? Math.max(...freqs) + 30 : 7125;
  }

  // 纵轴：dBm 范围。-95 是底噪，-20 是上限
  const dbMin = -95;
  const dbMax = -20;
  const dbSpan = dbMax - dbMin;

  const H = spectrumSize === 'large' ? 260 : 176;
  const W = 640;
  const padL = 30;
  const padR = 8;
  const padT = 12;
  const padB = 20;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const xOf = (freq) => padL + ((freq - freqMin) / (freqMax - freqMin)) * plotW;
  const yOf = (dbm) => padT + (1 - (dbm - dbMin) / dbSpan) * plotH;

  // 每个 AP 的能量分布：以中心频率为均值、按信道半宽做高斯衰减
  // σ 取信道半宽的 0.45，视觉上接近真实的频谱泄漏形态
  const sigmaOf = (ap) => {
    const halfW = (ap.channelWidthHint || (currentBand === '2.4' ? 10 : 20)) / 2;
    return Math.max(4, halfW * 0.55);
  };

  const myChannel = wifiData && wifiData.band === currentBand ? wifiData.channel : null;
  const myFreq = myChannel ? (currentBand === '2.4' ? 2407 + myChannel * 5 : 5000 + myChannel * 5) : null;

  // 1) 逐 AP 生成弧线
  const arcs = [];
  // 记录每列最强的 AP，用于判断同频冲突着色
  for (const ap of allAps) {
    if (!ap.frequency || ap.signal === null) continue;
    const sigma = sigmaOf(ap);
    const peak = Math.max(dbMin + 2, Math.min(dbMax, ap.signal));
    const isMine = myFreq && Math.abs(ap.frequency - myFreq) < 5 &&
      (myChannel === ap.channel);
    const isConflict = !isMine && myFreq &&
      Math.abs(ap.frequency - myFreq) < (currentBand === '2.4' ? 22 : 18);

    // 采样点：覆盖 ±3σ
    const f0 = ap.frequency - sigma * 3;
    const f1 = ap.frequency + sigma * 3;
    const steps = 34;
    const pts = [];
    for (let i = 0; i <= steps; i += 1) {
      const f = f0 + ((f1 - f0) * i) / steps;
      if (f < freqMin || f > freqMax) continue;
      const gauss = Math.exp(-Math.pow((f - ap.frequency) / sigma, 2) / 2);
      const dbm = dbMin + (peak - dbMin) * gauss;
      pts.push([xOf(f), yOf(dbm)]);
    }
    if (pts.length < 2) continue;

    let stroke;
    let fill;
    if (isMine) {
      stroke = '#0A84FF';
      fill = 'rgba(10,132,255,0.30)';
    } else if (isConflict) {
      stroke = 'rgba(255,69,58,0.85)';
      fill = 'rgba(255,69,58,0.14)';
    } else {
      stroke = 'rgba(90,200,250,0.55)';
      fill = 'rgba(90,200,250,0.10)';
    }

    const line = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
    const area = `${line} L${pts[pts.length - 1][0].toFixed(1)} ${yOf(dbMin).toFixed(1)} L${pts[0][0].toFixed(1)} ${yOf(dbMin).toFixed(1)} Z`;

    arcs.push({ isMine, isConflict, line, area, stroke, fill, ap });
  }

  // 非本机先画、本机后画，保证当前连接的弧线在最上层
  arcs.sort((a, b) => (a.isMine ? 1 : 0) - (b.isMine ? 1 : 0));

  const arcSvg = arcs.map((a) => `
    <path d="${a.area}" fill="${a.fill}"/>
    <path d="${a.line}" fill="none" stroke="${a.stroke}" stroke-width="${a.isMine ? 1.8 : 1.1}" stroke-linejoin="round"/>
  `).join('');

  // 2) 底噪基线
  const noiseY = yOf(-92);

  // 3) dBm 网格与刻度
  const gridLines = [];
  for (const db of [-90, -80, -70, -60, -50, -40, -30]) {
    const y = yOf(db);
    gridLines.push(`
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"
            stroke="rgba(255,255,255,0.09)" stroke-width="0.6" stroke-dasharray="2 3"/>
      <text x="${padL - 4}" y="${(y + 2).toFixed(1)}" text-anchor="end" font-size="6.5"
            fill="rgba(255,255,255,0.42)">${db}</text>`);
  }

  // 4) 横轴：信道刻度
  const ticks = [];
  if (currentBand === '2.4') {
    for (let ch = 1; ch <= 13; ch += 1) {
      const f = 2407 + ch * 5;
      if (f < freqMin || f > freqMax) continue;
      const x = xOf(f);
      const isMine = ch === myChannel;
      ticks.push(`
        <line x1="${x.toFixed(1)}" y1="${H - padB}" x2="${x.toFixed(1)}" y2="${H - padB + 3}"
              stroke="${isMine ? '#0A84FF' : 'rgba(255,255,255,0.2)'}" stroke-width="0.7"/>
        <text x="${x.toFixed(1)}" y="${H - padB + 12}" text-anchor="middle" font-size="6.5"
              fill="${isMine ? '#0A84FF' : 'rgba(255,255,255,0.5)'}" font-weight="${isMine ? '700' : '400'}">${ch}</text>`);
    }
  } else {
    // 5G/6G 信道多，隔几个标一个
    const chs = [...new Set(allAps.map((a) => a.channel))].sort((a, b) => a - b);
    const step = chs.length > 14 ? 3 : chs.length > 8 ? 2 : 1;
    chs.forEach((ch, i) => {
      if (i % step !== 0 && ch !== myChannel) return;
      const f = (currentBand === '5' ? 5000 : 5950) + ch * 5;
      const x = xOf(f);
      const isMine = ch === myChannel;
      ticks.push(`
        <line x1="${x.toFixed(1)}" y1="${H - padB}" x2="${x.toFixed(1)}" y2="${H - padB + 3}"
              stroke="${isMine ? '#0A84FF' : 'rgba(255,255,255,0.2)'}" stroke-width="0.7"/>
        <text x="${x.toFixed(1)}" y="${H - padB + 12}" text-anchor="middle" font-size="6.5"
              fill="${isMine ? '#0A84FF' : 'rgba(255,255,255,0.5)'}" font-weight="${isMine ? '700' : '400'}">${ch}</text>`);
    });
  }

  // 5) 本机所在信道标记线
  let myMarker = '';
  if (myFreq && myFreq >= freqMin && myFreq <= freqMax) {
    const x = xOf(myFreq);
    myMarker = `
      <line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${H - padB}"
            stroke="#0A84FF" stroke-width="0.8" stroke-dasharray="3 2" opacity="0.7"/>
      <rect x="${(x - 15).toFixed(1)}" y="${padT - 1}" width="30" height="9" rx="2" fill="#0A84FF" opacity="0.9"/>
      <text x="${x.toFixed(1)}" y="${padT + 5.5}" text-anchor="middle" font-size="6"
            fill="#fff" font-weight="600">CH ${myChannel}</text>`;
  }

  host.innerHTML = `
    <div class="spectrum-pro">
      <svg class="spectrum-chart size-${spectrumSize}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
        <rect x="0" y="0" width="${W}" height="${H}" rx="6" fill="#0E1116"/>
        ${gridLines.join('')}
        <line x1="${padL}" y1="${noiseY.toFixed(1)}" x2="${W - padR}" y2="${noiseY.toFixed(1)}"
              stroke="rgba(255,255,255,0.16)" stroke-width="0.7"/>
        ${arcSvg}
        ${myMarker}
        ${ticks.join('')}
        <text x="${padL}" y="${H - 4}" font-size="6.5" fill="rgba(255,255,255,0.35)">信道</text>
        <text x="${W - padR}" y="${H - 4}" text-anchor="end" font-size="6.5"
              fill="rgba(255,255,255,0.35)">dBm</text>
      </svg>
    </div>
    <div class="spectrum-axis">
      <span>${arcs.length} 条信号 · 共 ${allAps.length} 个 AP</span>
      <span>底噪 ${-92} dBm</span>
      <span>纵轴 -95 ~ -20 dBm</span>
    </div>`;

  // 图例右侧显示扫描时间与样本量
  const noteEl = $('spectrum-note');
  if (noteEl && spectrumData.scannedAt) {
    const t = new Date(spectrumData.scannedAt);
    const hms = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')}`;
    const sparse = totalAps <= 2;
    noteEl.textContent = `扫描于 ${hms} · ${totalAps} 个 AP` + (sparse ? '（系统仅报告可见网络）' : '');
  }
}

/** 日志 */
async function refreshLogs() {
  const host = $('log-list');
  const logs = await api.getLogs();
  if (!logs || logs.length === 0) {
    host.innerHTML = '<div class="empty" style="padding:20px">暂无日志，执行诊断后会自动记录</div>';
    return;
  }
  host.innerHTML = logs.slice(0, 100).map((e) => {
    const t = new Date(e.ts);
    const hh = String(t.getHours()).padStart(2, '0');
    const mm = String(t.getMinutes()).padStart(2, '0');
    const ss = String(t.getSeconds()).padStart(2, '0');
    const levelText = { info: '信息', warn: '警告', error: '异常', action: '操作' }[e.level] || e.level;
    return `
      <div class="log-row">
        <span class="log-time">${hh}:${mm}:${ss}</span>
        <span class="log-level ${e.level}">${levelText}</span>
        <span class="log-msg">${escapeHtml(e.message)}</span>
      </div>`;
  }).join('');
}

/* ==========================================================
   显示：显示器信息 / 屏幕测试
   ========================================================== */

async function refreshDisplays() {
  const host = $('display-list');
  const r = await api.getDisplays();
  if (!r || !r.ok || !r.displays || r.displays.length === 0) {
    host.innerHTML = '<div class="empty" style="padding:20px">未能读取显示器信息</div>';
    $('display-meta').textContent = '—';
    return;
  }

  $('display-meta').textContent = `共 ${r.displays.length} 台显示器 · 缩放 ${Math.round((r.screen ? r.screen.scaleFactor : 1) * 100)}%`;

  host.innerHTML = r.displays.map((d, i) => {
    const resText = d.currentResX && d.currentResY
      ? `${d.currentResX} × ${d.currentResY}`
      : (d.resolutionX ? `${d.resolutionX} × ${d.resolutionY}` : '—');
    return `
      <div class="display-item">
        <div class="display-head">
          <span class="display-name">${escapeHtml(d.model || '显示器 ' + (i + 1))}</span>
          ${d.main ? '<span class="display-badge">主显示器</span>' : ''}
          ${d.connection ? `<span class="display-badge" style="background:rgba(0,0,0,.05);color:var(--text-secondary)">${escapeHtml(d.connection)}</span>` : ''}
        </div>
        <div>
          <div class="dcell-label">当前分辨率</div>
          <div class="dcell-value">${resText}</div>
        </div>
        <div>
          <div class="dcell-label">刷新率</div>
          <div class="dcell-value">${d.currentRefreshRate ? d.currentRefreshRate + ' Hz' : '—'}</div>
        </div>
        <div>
          <div class="dcell-label">物理尺寸</div>
          <div class="dcell-value">${d.diagonalInch ? d.diagonalInch + ' 英寸' : '—'}</div>
        </div>
        <div>
          <div class="dcell-label">像素密度</div>
          <div class="dcell-value">${d.ppi ? d.ppi + ' PPI' : '—'}</div>
        </div>
      </div>`;
  }).join('');

  const gpus = r.gpus || [];
  $('gpu-list').innerHTML = gpus.length === 0
    ? '<div class="empty" style="padding:16px">未读取到显卡信息</div>'
    : gpus.map((g) => `
      <div style="display:flex;justify-content:space-between;padding:7px 0;border-bottom:1px solid var(--line);font-size:12px">
        <span style="font-weight:500">${escapeHtml(g.model || '未知')}</span>
        <span style="color:var(--text-secondary);font-variant-numeric:tabular-nums">
          ${g.vendor ? escapeHtml(g.vendor) + ' · ' : ''}${g.vram ? g.vram + ' MB' : ''}
        </span>
      </div>`).join('');
}

/** 屏幕测试全屏层 */
const TEST_BG = {
  black: { bg: '#000', hint: '纯黑 — 观察是否有常亮亮点' },
  white: { bg: '#fff', hint: '纯白 — 观察暗斑、灰尘与色偏', dark: true },
  red: { bg: '#FF3B30', hint: '纯红 — 观察是否有不亮的暗点' },
  green: { bg: '#34C759', hint: '纯绿 — 观察是否有不亮的暗点' },
  blue: { bg: '#0071E3', hint: '纯蓝 — 观察是否有不亮的暗点' },
  gray: { bg: '#808080', hint: '50% 灰 — 观察亮度均匀度与漏光' },
  gradient: { bg: 'linear-gradient(90deg,#000 0%,#fff 100%)', hint: '渐变 — 观察是否出现色带断层', dark: true },
  grid: { bg: '#000', hint: '网格 — 观察线条是否清晰、有无摩尔纹', grid: true }
};

let stlTimer = null;

function openScreenTest(kind) {
  const conf = TEST_BG[kind];
  if (!conf) return;
  const layer = $('screen-test-layer');
  const hint = $('stl-hint');

  layer.classList.remove('grid-mode');
  if (conf.grid) layer.classList.add('grid-mode');
  layer.style.background = conf.grid ? '' : conf.bg;
  hint.textContent = conf.hint + '　·　按 Esc 或点击任意位置退出';
  hint.style.color = conf.dark ? 'rgba(0,0,0,.5)' : 'rgba(255,255,255,.62)';
  hint.style.background = conf.dark ? 'rgba(255,255,255,.5)' : 'rgba(0,0,0,.4)';
  hint.classList.remove('fade');
  layer.classList.add('show');

  // 提示 2.5 秒后淡出，避免干扰观察
  clearTimeout(stlTimer);
  stlTimer = setTimeout(() => hint.classList.add('fade'), 2500);
}

function closeScreenTest() {
  const layer = $('screen-test-layer');
  layer.classList.remove('show', 'grid-mode');
  clearTimeout(stlTimer);
}

$('screen-test-layer').addEventListener('click', closeScreenTest);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeScreenTest();
});

document.querySelectorAll('.test-btn').forEach((b) => {
  b.addEventListener('click', () => openScreenTest(b.dataset.test));
});

$('btn-refresh-display').addEventListener('click', () => {
  refreshDisplays();
  toast('已刷新显示器信息');
});

$('btn-scan-spectrum').addEventListener('click', () => doAutoScan(true));

document.querySelectorAll('#band-switch button').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('#band-switch button').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    currentBand = b.dataset.band;
    if (spectrumData) renderSpectrum();
  });
});

$('btn-log-export').addEventListener('click', async () => {
  const r = await api.exportLogs();
  if (r && r.ok) toast('日志已导出：' + r.path, 4200);
  else if (r && !r.canceled) toast('导出失败：' + (r.message || '未知错误'));
});

$('btn-log-clear').addEventListener('click', async () => {
  await api.clearLogs();
  refreshLogs();
  toast('日志已清空');
});

/* ==========================================================
   本机网络信息 / 自动扫描 / 频谱尺寸
   ========================================================== */

/** 本机网络信息卡片 */
async function loadLocalInfo() {
  const r = await api.getLocalInfo();
  const host = $('local-grid');

  if (!r || !r.ok || !r.ifaces || r.ifaces.length === 0) {
    host.innerHTML = '<div class="empty" style="grid-column:1/-1;padding:20px">未能读取本机网络配置</div>';
    $('local-meta').textContent = '—';
    return;
  }

  const p = r.primary || r.ifaces[0];
  const typeText = p.type === 'wireless' ? '无线' : p.type === 'wired' ? '有线' : '未知';
  $('local-meta').textContent = `${p.iface} · ${typeText} · ${p.operstate === 'up' ? '已连接' : '未连接'}`;

  const cells = [];

  // 接口 + 类型
  cells.push({
    label: '网络接口',
    value: `${escapeHtml(p.iface)}<span class="iface-tag">${typeText}</span>`,
    hint: escapeHtml(p.ifaceName || '—')
  });

  // IPv4 + 掩码
  cells.push({
    label: 'IPv4 地址',
    value: p.ip4 ? escapeHtml(p.ip4) : '未分配',
    mono: true,
    hint: p.ip4subnet ? `掩码 ${p.ip4subnet}` : '—'
  });

  // 网关
  cells.push({
    label: '默认网关',
    value: r.gateway ? escapeHtml(r.gateway) : '—',
    mono: true,
    hint: r.gateway ? '内网出口' : '未获取'
  });

  // MAC
  cells.push({
    label: 'MAC 地址',
    value: p.mac ? escapeHtml(p.mac.toUpperCase()) : '—',
    mono: true,
    hint: p.dhcp ? 'DHCP 自动分配' : '静态配置'
  });

  // 链路速率
  cells.push({
    label: '链路速率',
    value: p.speed ? `${p.speed}<small>Mbps</small>` : '—',
    hint: p.type === 'wireless' ? '无线协商速率' : '有线链路速率'
  });

  // DNS
  const dnsList = (r.dns || []).slice(0, 2);
  cells.push({
    label: 'DNS 服务器',
    value: dnsList.length > 0 ? escapeHtml(dnsList[0]) : '—',
    mono: true,
    hint: dnsList.length > 1 ? `备用 ${dnsList[1]}` : (dnsList.length ? '单一 DNS' : '未配置')
  });

  // 累计流量（自本次运行起算的计数器值）
  cells.push({
    label: '累计接收',
    value: fmtBytes(r.rx),
    hint: `当前 ${fmtRate(r.rxSec)}`
  });

  cells.push({
    label: '累计发送',
    value: fmtBytes(r.tx),
    hint: `当前 ${fmtRate(r.txSec)}`
  });

  host.innerHTML = cells.map((c) => `
    <div class="local-cell">
      <div class="local-label">${escapeHtml(c.label)}</div>
      <div class="local-value${c.mono ? ' mono' : ''}">${c.value}</div>
      ${c.hint ? `<div class="local-hint">${c.hint}</div>` : ''}
    </div>`).join('');
}

/** 字节数格式化（不带速率后缀） */
function fmtBytes(bytes) {
  if (!bytes || bytes < 1) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

/* ---------- 自动扫描 ---------- */

const SCAN_INTERVAL = 15000; // 15 秒一轮，兼顾及时性与开销
let scanTimer = null;
let scanBusy = false;

function setScanBadge(scanning) {
  const el = $('scan-live');
  if (!el) return;
  el.classList.toggle('scanning', scanning);
  el.lastChild.textContent = scanning ? '扫描中' : '自动扫描';
}

function startAutoScan() {
  stopAutoScan();
  // 进入页面立即扫一次
  doAutoScan(true);
  scanTimer = setInterval(() => doAutoScan(false), SCAN_INTERVAL);
}

function stopAutoScan() {
  if (scanTimer) {
    clearInterval(scanTimer);
    scanTimer = null;
  }
}

async function doAutoScan(force) {
  if (scanBusy) return;
  scanBusy = true;
  setScanBadge(true);
  try {
    // force=true 时先让系统重新扫描一遍（netsh wlan refresh + 等待）
    const r = await api.getSpectrum({ refresh: force });
    if (r && r.ok) {
      spectrumData = r;
      renderSpectrum();
      // 先取无线详情，拿到当前连接的 SSID/BSSID/信道，
      // 否则列表无法标出哪一条是当前连接（会全部显示为普通行）
      const diag = await api.diagnoseWifi();
      if (diag && diag.ok) {
        if (diag.info) {
          wifiData = diag.info;
          renderRfGrid(wifiData);
        }
        renderWifiQuality(diag);
        renderWifiIssues(diag);
      }
      // 诊断完成后再渲染列表，确保当前连接可被正确标记
      renderWifiList();
    }
  } catch (e) {
    /* 单次扫描失败不打断定时器 */
  } finally {
    scanBusy = false;
    setScanBadge(false);
  }
}

/* ---------- 频谱尺寸档位 ---------- */
document.querySelectorAll('#spectrum-size button').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('#spectrum-size button').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    spectrumSize = b.dataset.size;
    const svg = document.querySelector('#spectrum-wrap .spectrum');
    if (svg) {
      svg.classList.remove('size-normal', 'size-large');
      svg.classList.add('size-' + spectrumSize);
    }
    // 尺寸变化需要按新高度重绘
    if (spectrumData) renderSpectrum();
  });
});

/* ==========================================================
   WiFi 信号明细表
   ========================================================== */

let wifiSort = 'signal';

/**
 * 渲染识别到的 WiFi 列表
 * 数据来源：spectrum.aps（扫描到的全部 AP）+ wifiData（当前连接）
 * 同一个 SSID 可能有多个 BSSID，这里按 BSSID 逐条列出（这才是真实的"每个信号"），
 * 但名称列显示 SSID，便于用户识别。
 */
function renderWifiList() {
  const tbody = $('wifi-tbody');
  if (!tbody) return;

  const aps = (spectrumData && spectrumData.aps) || [];
  if (aps.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--text-tertiary);padding:18px">未扫描到 WiFi 信号</td></tr>';
    $('wifi-list-meta').textContent = '0 个';
    return;
  }

  const myBssid = wifiData ? wifiData.bssid : null;
  const mySsid = wifiData ? wifiData.ssid : null;

  // 去重：同一 BSSID 只保留一条（有 BSSID 时按 BSSID，否则按 SSID+信道）
  const seen = new Set();
  const rows = [];
  for (const ap of aps) {
    const key = ap.bssid || `${ap.ssid}|${ap.channel}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // 当前连接判定：BSSID 完全一致最可靠；BSSID 不可比时退回 SSID+信道比对。
    // 两个条件取并集，避免系统给出的 BSSID 格式差异导致当前连接识别不出来。
    const myChannel = wifiData ? wifiData.channel : null;
    const bssidMatch = myBssid && ap.bssid &&
      String(ap.bssid).toLowerCase() === String(myBssid).toLowerCase();
    const ssidMatch = mySsid && ap.ssid === mySsid &&
      (myChannel === null || Number(ap.channel) === Number(myChannel));
    const isCurrent = !!(bssidMatch || ssidMatch);

    rows.push({
      ssid: ap.ssid || '(隐藏网络)',
      bssid: ap.bssid,
      channel: ap.channel,
      band: ap.band,
      signal: ap.signal,
      snr: ap.snr,
      isCurrent
    });
  }

  // 当前连接排最前，其余按选定维度排序
  rows.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (wifiSort === 'name') return String(a.ssid).localeCompare(String(b.ssid), 'zh');
    if (wifiSort === 'channel') return (a.channel || 0) - (b.channel || 0);
    return (b.signal || -999) - (a.signal || -999);
  });

  const bandText = { '2.4': '2.4G', '5': '5G', '6': '6G' };

  tbody.innerHTML = rows.map((r) => {
    const sig = r.signal !== null && r.signal !== undefined ? r.signal : null;
    const pct = sig === null ? 0 : Math.max(0, Math.min(100, ((sig + 100) / 60) * 100));
    const color = sig === null ? '#8E8E93' : sig >= -60 ? 'var(--c-green)' : sig >= -70 ? 'var(--c-orange)' : 'var(--c-red)';
    const snr = r.snr !== null && r.snr !== undefined ? r.snr : null;
    const snrColor = snr === null ? 'var(--text-tertiary)' : snr >= 30 ? 'var(--c-green)' : snr >= 25 ? 'var(--c-orange)' : 'var(--c-red)';

    // 宽度：当前连接用实测/推断值，其余按频段给保守值
    let width = '—';
    if (r.isCurrent && wifiData && wifiData.channelWidth) {
      width = wifiData.channelWidth + (wifiData.channelWidthEstimated ? '~' : '');
    } else if (r.band === '2.4') {
      width = '20';
    } else if (r.band === '5' || r.band === '6') {
      width = '—';
    }

    return `
      <tr class="${r.isCurrent ? 'current' : ''}">
        <td>
          <div class="wifi-name">
            <span class="wifi-name-text" title="${escapeHtml(r.ssid)}">${escapeHtml(r.ssid)}</span>
            ${r.isCurrent ? '<span class="wifi-cur-tag">当前</span>' : ''}
          </div>
        </td>
        <td class="num">
          <span class="sig-cell">
            <span>${sig !== null ? sig : '—'}</span>
            <span class="sig-bar"><span class="sig-bar-fill" style="width:${pct}%;background:${color}"></span></span>
          </span>
        </td>
        <td class="num" style="color:var(--text-tertiary)">${r.isCurrent && wifiData && wifiData.noise !== null ? wifiData.noise : '—'}</td>
        <td class="num" style="color:${snrColor};font-weight:500">${snr !== null ? snr : '—'}</td>
        <td class="num">${r.channel || '—'}</td>
        <td class="num" style="color:var(--text-secondary)">${width}</td>
        <td><span style="font-size:10px;padding:1px 5px;border-radius:3px;background:${
          r.band === '5' ? 'rgba(0,113,227,.1)' : r.band === '6' ? 'rgba(88,86,214,.12)' : 'rgba(52,199,89,.12)'
        };color:${
          r.band === '5' ? 'var(--c-blue)' : r.band === '6' ? '#5856D6' : '#1B8A3E'
        }">${bandText[r.band] || '—'}</span></td>
        <td class="num" style="color:var(--text-secondary)">${
          r.isCurrent && wifiData && wifiData.txRate ? wifiData.txRate : '—'
        }</td>
      </tr>`;
  }).join('');

  $('wifi-list-meta').textContent = `${rows.length} 个信号`;

  // 说明：噪音/宽度只对当前连接有效，其余为系统不提供的字段
  const noteEl = $('wifi-tbl-note');
  if (noteEl) {
    const hasOthers = rows.some((r) => !r.isCurrent);
    noteEl.textContent = hasOthers
      ? '说明：系统仅对本机当前连接提供噪音、信道宽度与协商速率，其余信号显示「—」；宽度带 ~ 表示推断值。'
      : '说明：宽度带 ~ 表示推断值。';
  }
}

// 表格排序切换
document.querySelectorAll('#wifi-sort button').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('#wifi-sort button').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    wifiSort = b.dataset.sort;
    renderWifiList();
  });
});

/* ==========================================================
   系统运行库
   ========================================================== */

async function loadRuntimes(force) {
  const grid = $('runtime-grid');
  if (!grid) return;
  const r = await api.getRuntimes(!!force);
  if (!r || !r.ok) {
    grid.innerHTML = '<div class="empty" style="grid-column:1/-1;padding:18px">检测失败</div>';
    $('runtime-meta').textContent = '—';
    return;
  }

  const items = r.items || [];
  $('runtime-meta').textContent = r.cached ? '缓存结果' : '刚刚检测';

  // 完备度摘要
  const summary = $('runtime-summary');
  const score = r.score !== null && r.score !== undefined ? r.score : null;
  const color = score >= 90 ? 'var(--c-green)' : score >= 70 ? 'var(--c-orange)' : 'var(--c-red)';
  summary.innerHTML = `
    <div class="rt-summary">
      <div class="rt-score" style="color:${color}">${score !== null ? score + '%' : '—'}</div>
      <div class="rt-bar-track"><div class="rt-bar-fill" style="width:${score || 0}%;background:${color}"></div></div>
      <div class="rt-desc">已安装 <b>${r.installedCount}</b> / ${r.totalCount} 项</div>
    </div>`;

  // 明细网格
  grid.innerHTML = items.map((i) => {
    const cls = i.installed ? '' : (i.required ? 'missing-required' : 'missing');
    const mark = i.installed ? '✓' : (i.required ? '!' : '–');
    let sub = '';
    if (i.installed) {
      if (i.detail) sub = i.detail;
      else if (i.versions && !Array.isArray(i.versions)) {
        const key = Object.keys(i.versions)[0];
        const v = i.versions[key] || [];
        sub = v.length ? `v${v[v.length - 1]}` : '已安装';
      } else if (Array.isArray(i.versions) && i.versions.length) {
        sub = i.versions.length + ' 个安装';
      }
    } else {
      sub = i.required ? '必备项缺失' : '未安装';
    }
    return `
      <div class="rt-item ${cls}" title="${escapeHtml(i.impact || '')}">
        <div class="rt-mark">${mark}</div>
        <div class="rt-body">
          <div class="rt-name">${escapeHtml(i.name)}</div>
          <div class="rt-sub">${escapeHtml(sub)}</div>
        </div>
      </div>`;
  }).join('');

  // 缺失项汇总（重点提示必备项）
  const box = $('runtime-missing');
  const reqMissing = r.requiredMissing || [];
  const missing = r.missing || [];

  if (reqMissing.length > 0) {
    box.innerHTML = `
      <div class="rt-missing-box danger">
        <div class="rt-missing-title">检测到 ${reqMissing.length} 项必备运行库缺失，可能导致软件无法启动</div>
        <div class="rt-missing-list">${reqMissing.map((i) =>
          `<b>${escapeHtml(i.name)}</b> — ${escapeHtml(i.impact || '')}`
        ).join('<br>')}</div>
      </div>`;
  } else if (missing.length > 0) {
    box.innerHTML = `
      <div class="rt-missing-box">
        <div class="rt-missing-title">${missing.length} 项常用运行库未安装（非必备，按需补装）</div>
        <div class="rt-missing-list">${missing.map((i) =>
          `<b>${escapeHtml(i.name)}</b> — ${escapeHtml(i.impact || '')}`
        ).join('<br>')}</div>
      </div>`;
  } else {
    box.innerHTML = '';
  }
}

$('btn-refresh-runtime').addEventListener('click', async () => {
  const btn = $('btn-refresh-runtime');
  btn.disabled = true;
  btn.textContent = '检测中…';
  await loadRuntimes(true);
  btn.disabled = false;
  btn.textContent = '重新检测';
  toast('运行库检测完成');
});

/* ==========================================================
   对外暴露（供 clean.js 等模块复用，避免重复实现）
   ========================================================== */

window.OpsLensApp = {
  toast,
  fmtBytes,
  switchPage,
  confirmSheet
};
