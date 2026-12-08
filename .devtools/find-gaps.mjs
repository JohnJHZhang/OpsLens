/**
 * 找出 AutoText 短语表的覆盖盲区。
 *
 * 做法：切到 en 后，收集每个页面里仍然「含中文」的文本节点，
 * 再把它们按中文片段切开，统计哪些片段反复出现——
 * 这些就是最该补进 PHRASES 的词。
 */
const base = process.env.CDP_BASE || 'http://127.0.0.1:9222';
const list = await (await fetch(`${base}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);

let id = 0;
const pending = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const send = (method, params = {}) => new Promise((r) => {
  const i = ++id; pending.set(i, r);
  ws.send(JSON.stringify({ id: i, method, params }));
});
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.result?.exceptionDetails) return null;
  return r.result?.result?.value;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
await new Promise((r) => ws.addEventListener('open', r));
await send('Runtime.enable');

const PAGES = ['overview', 'clean', 'settings', 'network', 'system', 'display', 'report'];

await ev(`window.I18N.setLang('en')`);
await wait(400);

const all = [];
for (const pg of PAGES) {
  await ev(`window.OpsLensApp && window.OpsLensApp.switchPage(${JSON.stringify(pg)})`);
  await wait(640);
  const r = await ev(`(() => {
    const root = document.getElementById('page-${pg}');
    if (!root) return [];
    const out = [];
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let n;
    while ((n = w.nextNode())) {
      const t = n.nodeValue.trim();
      if (!t || !/[\\u4e00-\\u9fa5]/.test(t)) continue;
      const p = n.parentNode;
      if (!p || ['SCRIPT','STYLE','TEXTAREA'].includes(p.nodeName)) continue;
      if (p.closest('[data-i18n-ignore]')) continue;
      out.push(t);
    }
    return out;
  })()`);
  if (Array.isArray(r)) r.forEach((t) => all.push({ pg, t }));
}

// 提取中文片段，统计出现次数
const freq = new Map();
for (const { t } of all) {
  // 按「非中文」切开，连续中文算一段
  const segs = t.match(/[\u4e00-\u9fa5]+/g) || [];
  for (const s of segs) {
    if (s.length < 1) continue;
    freq.set(s, (freq.get(s) || 0) + 1);
  }
}

const sorted = [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
console.log(`\n未翻译文本 ${all.length} 条，中文片段 ${sorted.length} 种\n`);
console.log('出现次数最多的片段：');
sorted.slice(0, 60).forEach(([s, c]) => console.log(`  ${String(c).padStart(3)}×  ${s}`));

console.log('\n完整未翻译文本（前 50 条）：');
all.slice(0, 50).forEach((o) => console.log(`  [${o.pg}] ${o.t.slice(0, 90)}`));

await ev(`window.I18N.setLang('zh-CN')`);
ws.close();
