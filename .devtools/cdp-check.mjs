/**
 * 通过 CDP 连接正在运行的 OpsLens 实例，采集各页面渲染状态与控制台错误。
 * 不依赖 playwright，只用 Node 内置能力 + WebSocket（Node 22 自带）。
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
const consoleMsgs = [];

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
  if (msg.method === 'Runtime.consoleAPICalled') {
    const txt = msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' ');
    if (msg.params.type === 'error') errors.push('CONSOLE.ERROR: ' + txt);
    else consoleMsgs.push(msg.params.type + ': ' + txt);
  }
  if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
    errors.push('LOG.ERROR: ' + msg.params.entry.text);
  }
});

const send = (method, params = {}) =>
  new Promise((res) => {
    const mid = ++id;
    pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });

const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
    awaitPromise: true
  });
  if (r.result?.exceptionDetails) return '<ERR ' + r.result.exceptionDetails.text + '>';
  return r.result?.result?.value;
};

await new Promise((res) => ws.addEventListener('open', res));
await send('Runtime.enable');
await send('Log.enable');
await send('Page.enable');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 等首轮采集与探测完成
await wait(11000);

const out = [];
const log = (s) => { out.push(s); console.log(s); };

log('=== 窗口与平台 ===');
log('标题: ' + await evaluate('document.title'));
log('视口: ' + await evaluate('innerWidth + "x" + innerHeight'));
log('preload 桥可用: ' + await evaluate('!!window.opslens'));
const plat = await evaluate('window.opslens ? window.opslens.getPlatform() : null');
log('平台信息: ' + JSON.stringify(plat));

log('\n=== 导航项 ===');
log(JSON.stringify(await evaluate(
  '[...document.querySelectorAll(".nav-item")].map(e => e.dataset.page + ":" + e.querySelector("span").textContent)'
)));

log('\n=== 总览页快照 ===');
log('健康分: ' + await evaluate('(document.querySelector("#score-num")||{}).textContent'));
log('等级: ' + await evaluate('(document.querySelector("#score-grade")||{}).textContent'));
for (const sel of ['#c-phenomenon', '#c-attribution', '#c-advice', '#hero-explain']) {
  log(sel + ': ' + await evaluate(`(document.querySelector("${sel}")||{}).textContent`));
}

const layers = await evaluate(`[...document.querySelectorAll('#layers .layer')].map(e => ({
  id: e.dataset.layer,
  cls: e.className.replace('layer ',''),
  name: (e.querySelector('.layer-name')||{}).textContent,
  val: (e.querySelector('.layer-val')||{}).textContent
}))`);
log('\n六层状态:');
for (const l of layers || []) log(`  ${l.id} ${l.name} → ${l.val} [${l.cls}]`);

log('\n=== 逐页切换检查 ===');
const pages = ['overview', 'network', 'system', 'display', 'report', 'settings'];
for (const p of pages) {
  await evaluate(`document.querySelector('.nav-item[data-page="${p}"]').click()`);
  await wait(1400);
  const info = await evaluate(`(() => {
    const sec = document.querySelector('#page-${p}');
    if (!sec) return {ok:false, reason:'section missing'};
    const r = sec.getBoundingClientRect();
    return {
      ok: true,
      active: sec.classList.contains('active'),
      w: Math.round(r.width), h: Math.round(r.height),
      texts: sec.innerText.replace(/\\s+/g,' ').slice(0, 120)
    };
  })()`);
  log(`[${p}] active=${info.active} ${info.w}x${info.h} | ${info.texts}`);
}

log('\n=== 布局溢出检查 ===');
log(await evaluate(`(() => {
  const de = document.documentElement;
  return 'scrollW=' + de.scrollWidth + ' clientW=' + de.clientWidth +
         ' 横向溢出=' + (de.scrollWidth > de.clientWidth + 1);
})()`));

log('\n=== 控制台错误 ===');
if (errors.length === 0) log('无错误');
else errors.slice(0, 15).forEach((e) => log('  ' + e));

ws.close();
