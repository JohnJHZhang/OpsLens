/**
 * 新页面验收：逐页进入并抓取真实渲染结果。
 *
 * 目的：确认四个新增页面不只是「DOM 存在」，而是真的取到了数据并渲染出来。
 * 子进程在当前环境不可派生，所以这里必须依赖运行中的应用自身去执行系统调用。
 */

const base = process.env.CDP_BASE || 'http://127.0.0.1:9222';
const list = await (await fetch(`${base}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
if (!page) {
  console.error('未找到页面目标');
  process.exit(1);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
});
const send = (method, params = {}) => new Promise((res) => {
  const mid = ++id;
  pending.set(mid, res);
  ws.send(JSON.stringify({ id: mid, method, params }));
});
await new Promise((res) => ws.addEventListener('open', res));

const js = async (code) => {
  const r = await send('Runtime.evaluate', {
    expression: code,
    awaitPromise: true,
    returnByValue: true
  });
  if (r.result && r.result.exceptionDetails) {
    return { __error: r.result.exceptionDetails.text };
  }
  return r.result && r.result.result ? r.result.result.value : null;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('等待应用完成初始化…');
await sleep(6000);

// 1) 确认新脚本已加载
const loaded = await js(`JSON.stringify({
  InspectorPage: !!window.InspectorPage,
  navCount: document.querySelectorAll('.nav-item').length,
  pages: [...document.querySelectorAll('.page')].map(p=>p.id),
  apiKeys: window.opslens ? ['listProcesses','inspectProcess','processAction','getStartupItems','getServices','getStorageDetail','getUsers','revealPath'].filter(k=>typeof window.opslens[k]==='function') : []
})`);
console.log('\n[加载状态]', loaded);

// 2) 逐页进入并取值
const checks = [
  {
    page: 'process',
    name: '进程页',
    expr: `(function(){
      var rows = document.querySelectorAll('#proc-list .proc-row').length;
      var count = (document.getElementById('proc-count')||{}).textContent||'';
      var guarded = document.querySelectorAll('#proc-list .proc-row.guarded').length;
      var first = document.querySelector('#proc-list .proc-row');
      return JSON.stringify({rows:rows, count:count, guarded:guarded, first:first?first.textContent.replace(/\\s+/g,' ').trim().slice(0,60):''});
    })()`
  },
  {
    page: 'startup',
    name: '启动项页',
    expr: `(function(){
      var rows = document.querySelectorAll('#startup-list .list-row').length;
      var stats = [...document.querySelectorAll('#startup-stats .stat-box')].map(function(b){return b.textContent.replace(/\\s+/g,' ').trim()});
      var first = document.querySelector('#startup-list .list-title');
      return JSON.stringify({rows:rows, stats:stats, first:first?first.textContent.trim():''});
    })()`
  },
  {
    page: 'services',
    name: '服务页',
    expr: `(function(){
      var rows = document.querySelectorAll('#services-list .list-row').length;
      var stats = [...document.querySelectorAll('#services-stats .stat-box')].map(function(b){return b.textContent.replace(/\\s+/g,' ').trim()});
      var note = (document.getElementById('services-note')||{}).textContent||'';
      return JSON.stringify({rows:rows, stats:stats, note:note});
    })()`
  },
  {
    page: 'users',
    name: '用户与存储页',
    expr: `(function(){
      var u = document.querySelectorAll('#users-list .list-row').length;
      var s = document.querySelectorAll('#sessions-list .list-row').length;
      var st = document.querySelectorAll('#storage-list .list-row').length;
      var io = (document.getElementById('storage-io')||{}).textContent||'';
      var cur = (document.getElementById('users-current')||{}).textContent||'';
      return JSON.stringify({users:u, sessions:s, storage:st, io:io, current:cur});
    })()`
  }
];

console.log('\n[逐页验收]');
for (const c of checks) {
  await js(`document.querySelector('.nav-item[data-page="${c.page}"]').click(); void 0`);
  // 系统调用需要时间，给 4.5 秒
  await sleep(4500);
  const r = await js(c.expr);
  console.log(`  ${c.name}: ${r}`);
}

// 3) 切语言后新页面是否被翻译
await js(`document.querySelector('.nav-item[data-page="startup"]').click(); void 0`);
await sleep(1200);
const before = await js(`(document.querySelector('#page-startup .page-title')||{}).textContent||''`);
await js(`window.I18N && window.I18N.setLang('en')`);
await sleep(1800);
const after = await js(`(document.querySelector('#page-startup .page-title')||{}).textContent||''`);
await js(`window.I18N && window.I18N.setLang('zh-CN')`);
await sleep(1200);
const back = await js(`(document.querySelector('#page-startup .page-title')||{}).textContent||''`);
console.log(`\n[多语言] 启动项标题：中文「${before}」→ 英文「${after}」→ 切回「${back}」`);

// 4) 控制台是否有报错
const errs = await js(`JSON.stringify(window.__errs || [])`);
console.log('[页面错误收集]', errs);

ws.close();
