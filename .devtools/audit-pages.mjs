/**
 * 逐页真实覆盖率检查。
 *
 * 关键：必须真的切到那一页再统计。
 * 之前只统计 #page-overview，而其它页在 display:none 状态下也有文本节点，
 * 但「隐藏页没渲染」和「隐藏页没翻译」是两件事，只有切过去才能确认。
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
  if (r.result?.exceptionDetails) return { __err: r.result.exceptionDetails.text };
  return r.result?.result?.value;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
await new Promise((r) => ws.addEventListener('open', r));
await send('Runtime.enable');

const PAGES = ['overview', 'clean', 'settings', 'network', 'system', 'display', 'report'];
const LANGS = (process.env.LANGS || 'en,ko,ja,zh-TW').split(',');

/**
 * 简体专有字：只在简体中文里出现的字形。
 *
 * 绝不能把「断 / 内 / 温 / 体 / 参 / 单 / 对 / 现 / 发 / 开 / 关 / 记」这类
 * 中日共用字形算进来——日文里 `診断`、`範囲内`、`温度` 都是正确写法，
 * 早先把它们判成未翻译，导致日文覆盖率被低估了近 10 个百分点。
 */
/**
 * 简体专有字（严格版）。
 *
 * 只收录「简体独有、繁体与日文都不会出现」的字形。
 * 踩过的坑：
 *   - 「断 / 内 / 温 / 体 / 参 / 单 / 对 / 现 / 发 / 开 / 关 / 记 / 点 / 数 / 致 / 静」
 *     都是中日共用字形，早先混入后把日文界面全判成未翻译（覆盖率被低估 10 个点）。
 */
const SIMPLIFIED =
  '个这们无扫删确认缓显统网络软库应选设语图检测质电脑过还设备择读取' +
  '击执务双变叠览视讯议资讯标注热爱独环产毕疗盘着离积称' +
  '穷竞赛节约脏脸艺节获营虑补规订讨让训讲许论访证评词试话详误' +
  '说请调谈谢贝负贡财责败货贩贪贫购贯贱贴贵贷贸费贺贼赁资赋赌赏赔赖赚赛赞' +
  '赠赢赵赶趋趟车轨转轮轰轻载较辅辆辈辉辐输辖辞辩边达迁运进远违连迟适逊递' +
  '逻遗邮邻郑释里钉针钓钟钢钥钦钩钮钱钳钻铁铃铅铜铝铭银铺链销锁锅锋错键锯' +
  '镇镜长门闪闭问闯闲间闷闸闹闻阀阁阅队阶阳阴阵际陆陈陕险随隐难雾韦韩页' +
  '顶项顺须顽顾顿预领颇频颗题颜额风飞饥饭饮饰饱饲饶饼馆首驱驳驶驻驾验骑骗' +
  '骤鲁鲜鸟鸡鸣鸭鸿鹅鹰麦黄齐齿龄龙龟';

const SIMPLIFIED_SET = new Set(SIMPLIFIED.split(''));

const COLLECT = (pg) => `(() => {
  const root = document.getElementById('page-${pg}');
  if (!root) return { err: 'no page' };
  const out = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  let n;
  while ((n = w.nextNode())) {
    const t = n.nodeValue.trim();
    if (!t) continue;
    const p = n.parentNode;
    if (!p || ['SCRIPT', 'STYLE', 'TEXTAREA'].includes(p.nodeName)) continue;
    if (p.closest('[data-i18n-ignore]')) continue;
    out.push(t);
  }
  return { list: [...new Set(out)] };
})()`;

const summary = {};
for (const lang of LANGS) {
  await ev(`window.I18N.setLang(${JSON.stringify(lang)})`);
  await wait(400);
  summary[lang] = { total: 0, bad: [] };

  for (const pg of PAGES) {
    await ev(`window.OpsLensApp && window.OpsLensApp.switchPage(${JSON.stringify(pg)})`);
    await wait(520);
    const r = await ev(COLLECT(pg));
    if (!r || r.err) { console.log(`  [${lang}] ${pg} 取不到`); continue; }
    let bad;
    if (lang === 'en' || lang === 'ko') bad = r.list.filter((t) => /[\u4e00-\u9fa5]/.test(t));
    else bad = r.list.filter((t) => [...t].some((c) => SIMPLIFIED_SET.has(c)));
    summary[lang].total += r.list.length;
    summary[lang].bad.push(...bad.map((t) => `${pg}: ${t}`));
  }
}

console.log('\n' + '='.repeat(72));
for (const lang of LANGS) {
  const s = summary[lang];
  const rate = s.total ? (((s.total - s.bad.length) / s.total) * 100).toFixed(1) : '0.0';
  console.log(`\n【${lang}】文本 ${s.total} 条，未翻译 ${s.bad.length} 条，覆盖率 ${rate}%`);
  if (s.bad.length) {
    s.bad.slice(0, 18).forEach((t) => console.log('   · ' + t.slice(0, 110)));
    if (s.bad.length > 18) console.log(`   … 另有 ${s.bad.length - 18} 条`);
  }
}

// 切回中文
await ev(`window.I18N.setLang('zh-CN')`);
const back = await ev(COLLECT('overview'));
console.log(`\n切回 zh-CN 后首页文本数：${back.list ? back.list.length : 0}`);
if (back.list) console.log('  样例：' + back.list.slice(0, 6).join(' | '));

ws.close();
