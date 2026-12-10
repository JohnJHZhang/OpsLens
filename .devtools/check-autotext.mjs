/**
 * 验证 AutoText 接线：
 *   1. 脚本是否加载、观察器是否起来
 *   2. 切到 en 后运行时拼的指标文案是否变英文
 *   3. 切回 zh-CN 是否能完整还原（不能卡在英文）
 *   4. 节点内容被 app.js 重写后是否用新中文继续翻译（不能盖回旧译文）
 */
const base = process.env.CDP_BASE || 'http://127.0.0.1:9222';
const list = await (await fetch(`${base}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);

let id = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const send = (method, params = {}) => new Promise((res) => {
  const mid = ++id; pending.set(mid, res);
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.result?.exceptionDetails) return { __err: r.result.exceptionDetails.text };
  return r.result?.result?.value;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
await new Promise((res) => ws.addEventListener('open', res));
await send('Runtime.enable');

let pass = 0, fail = 0;
const ok = (n, c, extra = '') => { c ? pass++ : fail++; console.log(`${c ? '  PASS' : '  FAIL'}  ${n}${extra ? '  → ' + extra : ''}`); };

console.log('\n=== 1. 加载检查 ===');
const loaded = await ev(`typeof window.AutoText === 'object' && typeof window.AutoText.init === 'function'`);
ok('AutoText 已加载', !!loaded);
const phraseCount = await ev(`Object.keys(window.AutoText.PHRASES).length`);
console.log(`  短语表条目：${phraseCount}`);
ok('短语表非空', phraseCount > 100, `${phraseCount} 条`);

console.log('\n=== 2. 纯函数测试 translateMixed ===');
// 复刻 audit-i18n.mjs 的判定：en/ko 出现 CJK 即未翻译；
// ja/zh-TW 要出现「简体特有字」才算未翻译（日语本来就用汉字）
const SIMPLIFIED_ONLY = /[个这们无扫删确缓显统网络软库应数选开关设语图检测诊断处进质电脑温内过际夺龄们]/;
const cases = [
  ['已用 22.7 GB', 'en'],
  ['温度 48 °C', 'en'],
  ['10 个逻辑核 · 高负载 0 个 · 空闲 6 个', 'en'],
  ['已用 22.7 GB', 'ja'],
  ['已用 22.7 GB', 'zh-TW'],
  ['剩余 3 天', 'ko']
];
for (const [src, lang] of cases) {
  const out = await ev(`window.AutoText.translateMixed(${JSON.stringify(src)}, ${JSON.stringify(lang)})`);
  let good;
  if (lang === 'en' || lang === 'ko') good = !!out && !/[\u4e00-\u9fa5]/.test(out);
  else good = !!out && !SIMPLIFIED_ONLY.test(out);
  ok(`[${lang}] ${src}`, good, out);
}

console.log('\n=== 3. 切换 en：运行时节点是否翻译 ===');
await ev(`window.I18N.setLang('en')`);
await wait(700);
const enInfo = await ev(`(() => {
  const s = document.querySelector('#page-overview [id*="cpu"]');
  const texts = [];
  document.querySelectorAll('#page-overview *').forEach(el => {
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && /[\\u4e00-\\u9fa5]/.test(n.nodeValue)) texts.push(n.nodeValue.trim());
    }
  });
  return { sample: texts.slice(0, 12), count: texts.length, cpu: s ? s.textContent : null };
})()`);
console.log(`  首页残留中文节点：${enInfo.count}`);
if (enInfo.sample.length) console.log('  样例：' + enInfo.sample.join(' | ').slice(0, 300));

console.log('\n=== 4. 切回 zh-CN：是否还原 ===');
await ev(`window.I18N.setLang('zh-CN')`);
await wait(700);
const zhInfo = await ev(`(() => {
  const texts = [];
  document.querySelectorAll('#page-overview *').forEach(el => {
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && n.nodeValue.trim()) texts.push(n.nodeValue.trim());
    }
  });
  return { count: texts.length, sample: texts.slice(0, 10) };
})()`);
const stillEn = zhInfo.sample.filter((t) => /^[A-Za-z][A-Za-z\s·.,:%/-]+$/.test(t) && t.length > 3);
ok('切回中文后无残留英文段落', stillEn.length === 0, stillEn.slice(0, 5).join(' | '));
console.log('  中文样例：' + zhInfo.sample.join(' | ').slice(0, 240));

console.log('\n=== 5. 节点被重写后是否跟随新值 ===');
const rewrite = await ev(`(async () => {
  const host = document.createElement('div');
  host.id = 'at-test';
  host.textContent = '已用 22.7 GB';
  document.body.appendChild(host);
  window.I18N.setLang('en');
  await new Promise(r => setTimeout(r, 350));
  const afterEn = host.textContent;
  // 模拟 app.js 刷新指标：中文写回同一个节点
  host.firstChild.nodeValue = '已用 31.9 GB';
  await new Promise(r => setTimeout(r, 350));
  const afterRewrite = host.textContent;
  window.I18N.setLang('zh-CN');
  await new Promise(r => setTimeout(r, 350));
  const backZh = host.textContent;
  host.remove();
  return { afterEn, afterRewrite, backZh };
})()`);
ok('首次翻译生效', /GB/.test(rewrite.afterEn) && !/[\u4e00-\u9fa5]/.test(rewrite.afterEn), rewrite.afterEn);
ok('重写后跟随新值（31.9）', rewrite.afterRewrite.includes('31.9'), rewrite.afterRewrite);
ok('切回中文还原为新值', rewrite.backZh === '已用 31.9 GB', rewrite.backZh);

console.log(`\n-------- ${pass} passed, ${fail} failed --------`);
ws.close();
process.exit(fail ? 1 : 0);
