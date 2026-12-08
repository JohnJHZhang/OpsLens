/**
 * 通过 CDP 验证新增功能：清理页、多语言、壁纸、一键加速。
 * 不依赖 playwright，只用 Node 22 内置 WebSocket。
 */
const PORT = process.env.CDP_PORT || 9222;
const base = `http://127.0.0.1:${PORT}`;

const list = await (await fetch(`${base}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
if (!page) { console.log('未找到页面目标'); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
const errors = [];

ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails;
    errors.push('EXCEPTION: ' + (d.exception?.description || d.text));
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    errors.push('CONSOLE: ' + msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  }
  if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
    errors.push('LOG: ' + msg.params.entry.text);
  }
});

const send = (method, params = {}) =>
  new Promise((res) => {
    const mid = ++id;
    pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });

const evaluate = async (expr, awaitPromise = false) => {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
    awaitPromise,
    userGesture: true
  });
  if (r.result?.exceptionDetails) {
    return { __err: r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text };
  }
  return r.result?.result?.value;
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const line = (s = '') => console.log(s);
const hr = (t) => { line(); line('───── ' + t + ' ' + '─'.repeat(Math.max(0, 34 - t.length))); };

await new Promise((res) => ws.addEventListener('open', res));
await send('Runtime.enable');
await send('Log.enable');

/* ---------- 1. 脚本加载 ---------- */
hr('脚本与模块加载');
line('I18N: ' + JSON.stringify(await evaluate('!!window.I18N')));
line('Wallpaper: ' + JSON.stringify(await evaluate('!!window.Wallpaper')));
line('CleanPage: ' + JSON.stringify(await evaluate('!!window.CleanPage')));
line('OpsLensApp: ' + JSON.stringify(await evaluate('!!window.OpsLensApp')));
line('导航项: ' + JSON.stringify(await evaluate(
  `[...document.querySelectorAll('.nav-item')].map(n=>n.dataset.page).join(',')`)));

/* ---------- 2. 清理页 ---------- */
hr('清理页');
await evaluate(`document.querySelector('.nav-item[data-page="clean"]').click()`);
await wait(1200);

line('标签数: ' + JSON.stringify(await evaluate(
  `document.querySelectorAll('.clean-tab').length`)));
line('当前模块: ' + JSON.stringify(await evaluate(`window.CleanPage.state.mod`)));
line('工具栏按钮: ' + JSON.stringify(await evaluate(
  `['clean-scan','clean-run','clean-toggle-all','clean-scan-all'].map(i=>i+':'+!!document.getElementById(i)).join(' ')`)));

// 各模块逐个切换，检查报错
const mods = await evaluate(`Object.keys(window.CleanPage.state.results)`);
line('已缓存结果: ' + JSON.stringify(mods));

for (const m of ['junk', 'bigFiles', 'leftovers', 'aiTools', 'aiModels', 'social', 'slimming', 'drivers', 'registry']) {
  await evaluate(`window.CleanPage.selectMod(${JSON.stringify(m)})`);
  await wait(350);
  const info = await evaluate(`(() => {
    const tabs = document.querySelectorAll('.clean-tab').length;
    const active = document.querySelector('.clean-tab.active')?.dataset.mod;
    const list = document.getElementById('clean-list');
    return { active, rows: list ? list.querySelectorAll('.clean-row').length : -1,
             empty: list ? (list.querySelector('.empty')?.textContent || '').slice(0,30) : '' };
  })()`);
  line(`  ${m.padEnd(11)} 激活=${info.active} 行数=${info.rows} ${info.empty ? '「'+info.empty+'」' : ''}`);
}

/* ---------- 3. 真实扫描一个模块 ---------- */
hr('真实扫描（垃圾清理）');
await evaluate(`window.CleanPage.selectMod('junk')`);
await wait(300);
await evaluate(`document.getElementById('clean-scan').click()`);
await wait(6000);
const scanRes = await evaluate(`(() => {
  const st = window.CleanPage.state;
  const b = st.results.junk;
  const rows = document.querySelectorAll('#clean-list .clean-row').length;
  return {
    items: b ? (b.items||[]).length : -1,
    rows,
    summary: document.getElementById('clean-summary')?.textContent,
    runDisabled: document.getElementById('clean-run')?.disabled,
    selected: st.selected.size
  };
})()`);
line('结果: ' + JSON.stringify(scanRes));

/* ---------- 4. 多语言 ---------- */
hr('多语言');
const langs = ['zh-CN', 'zh-TW', 'en', 'ko', 'ja'];
for (const l of langs) {
  await evaluate(`window.I18N.setLang(${JSON.stringify(l)})`);
  await wait(500);
  const sample = await evaluate(`(() => {
    const nav = [...document.querySelectorAll('.nav-item span')].map(s=>s.textContent).slice(0,7).join('/');
    const title = document.querySelector('#page-clean .page-title')?.textContent;
    const tab = document.querySelector('.clean-tab')?.textContent;
    const run = document.getElementById('clean-run')?.textContent;
    return { nav, title, tab, run };
  })()`);
  line(`  ${l.padEnd(6)} 导航=${sample.nav}`);
  line(`  ${''.padEnd(6)} 清理页=${sample.title} 标签=${sample.tab} 按钮=${sample.run}`);
}
// 复位
await evaluate(`window.I18N.setLang('zh-CN')`);
await wait(300);
line('复位中文: ' + JSON.stringify(await evaluate(`document.querySelector('#page-clean .page-title')?.textContent`)));

/* ---------- 5. 壁纸 ---------- */
hr('壁纸');
line('初始: ' + JSON.stringify(await evaluate(`(() => {
  const s = window.Wallpaper.state;
  return { src: !!s.src, fit: s.fit, light: s.clarity.light, dark: s.clarity.dark };
})()`)));

// 造一张小图测试三种适配与清晰度（用 toBlob，避免 fetch data: 受 CSP connect-src 限制）
await evaluate(`(async () => {
  const c = document.createElement('canvas');
  c.width = 320; c.height = 200;
  const x = c.getContext('2d');
  const g = x.createLinearGradient(0,0,320,200);
  g.addColorStop(0,'#5B8DEF'); g.addColorStop(1,'#B06AB3');
  x.fillStyle = g; x.fillRect(0,0,320,200);
  const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
  const file = new File([blob], 'test.png', { type: 'image/png' });
  await window.Wallpaper.setFromFile(file);
  return true;
})()`, true);
await wait(700);
line('应用后 src: ' + JSON.stringify(await evaluate(`(() => {
  const s = window.Wallpaper.state;
  return { hasSrc: !!s.src, len: s.src ? s.src.length : 0, fit: s.fit };
})()`)));

for (const fit of ['cover', 'contain', 'auto']) {
  await evaluate(`window.Wallpaper.setFit('${fit}')`);
  await wait(250);
  const r = await evaluate(`(() => {
    const img = document.querySelector('.wallpaper-img');
    return { size: img?.style.backgroundSize, repeat: img?.style.backgroundRepeat,
             has: document.body.classList.contains('has-wallpaper') };
  })()`);
  line(`  ${fit.padEnd(8)} size=${r.size} repeat=${r.repeat} 生效=${r.has}`);
}

await evaluate(`window.Wallpaper.setClarity('light', 0)`);
await wait(250);
const blur = await evaluate(`document.querySelector('.wallpaper-img')?.style.filter`);
line('浅色清晰度 0% → filter: ' + JSON.stringify(blur));
await evaluate(`window.Wallpaper.setClarity('light', 1)`);
await wait(250);
line('浅色清晰度 100% → filter: ' + JSON.stringify(
  await evaluate(`document.querySelector('.wallpaper-img')?.style.filter`)));

// 深浅模式遮罩不同
await evaluate(`document.body.classList.add('dark'); window.Wallpaper.render()`);
await wait(300);
line('深色遮罩: ' + JSON.stringify(await evaluate(
  `document.querySelector('.wallpaper-veil')?.style.background`)));
await evaluate(`document.body.classList.remove('dark'); window.Wallpaper.render()`);
await wait(300);
line('浅色遮罩: ' + JSON.stringify(await evaluate(
  `document.querySelector('.wallpaper-veil')?.style.background`)));

await evaluate(`window.Wallpaper.clear()`);
await wait(300);
line('清除后 has-wallpaper: ' + JSON.stringify(await evaluate(
  `document.body.classList.contains('has-wallpaper')`)));

/* ---------- 6. 一键加速 ---------- */
hr('一键加速');
await evaluate(`document.querySelector('.nav-item[data-page="overview"]').click()`);
await wait(800);
line('按钮存在: ' + JSON.stringify(await evaluate(`!!document.getElementById('btn-boost')`)));
await evaluate(`document.getElementById('btn-boost').click()`);
await wait(8000);
const boost = await evaluate(`(() => ({
  visible: !document.getElementById('boost-bar')?.hidden,
  title: document.getElementById('boost-title')?.textContent,
  sub: document.getElementById('boost-sub')?.textContent
}))()`);
line('结果条: ' + JSON.stringify(boost));

/* ---------- 7. 布局与错误 ---------- */
hr('布局与错误');
for (const p of ['overview', 'clean', 'settings']) {
  await evaluate(`document.querySelector('.nav-item[data-page="${p}"]').click()`);
  await wait(700);
  const lay = await evaluate(`(() => {
    const c = document.getElementById('content');
    const issues = [];
    document.querySelectorAll('.page.active *').forEach(el => {
      const r = el.getBoundingClientRect();
      const cr = c.getBoundingClientRect();
      if (r.width > 0 && r.right > cr.right + 3) {
        issues.push(el.tagName.toLowerCase()+'.'+(el.className||'').toString().slice(0,20));
      }
    });
    return { overflow: c.scrollWidth > c.clientWidth + 2, issues: issues.slice(0,4) };
  })()`);
  line(`  ${p.padEnd(9)} 横向溢出=${lay.overflow} 越界=${JSON.stringify(lay.issues)}`);
}

line();
line('JS 错误: ' + (errors.length ? '\n  ' + errors.join('\n  ') : '无'));
ws.close();
process.exit(0);
