/**
 * 语言切换压力测试（稳健版）。
 *
 * 第一版按数组下标逐条比对，有两个假阳性：
 *   1. 指标数字会随时间变化（23.3% → 23.2%），这不是缺陷
 *   2. 节点增删会让后续全部错位，报出一堆并不存在的差异
 *
 * 现在改成「字形归属」判定：
 *   切回简体后，若某条文本仍含繁体专有字 / 日文假名 / 韩文，才算真残留。
 * 这样才能区分「翻译坏了」和「数据变了」。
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

const PAGE_IDS = ['overview', 'clean', 'network', 'system', 'display', 'report', 'settings'];

/**
 * 繁体专有字：这些字形简体不用。
 * 必须逐字核对过，不能凭印象——「用」「系」「统」「记」「录」这类
 * 简繁同形的字一旦混进来，就会把正常简体文本全判成残留。
 */
const TRAD_ONLY =
  '總覽網路系統顯示記錄裝置資訊處理軟體記憶磁碟顯卡訊號強雜閘連線鏈品質無線頻譜掃描診斷匯出測試偵測載入確認刪除後會啟動變慢註冊錶' +
  '週邊鍵盤滑鼠螢幕參數評測結論歸因建議異常現象項目影響排序日誌暫無偵測等待讀取採集初始化射頻分析識別目標服務公網內名稱噪比通道' +
  '上行下行速障礙傳輸接收發送錯誤警報警告訊息對話框按鈕圖示選單開啟關閉確定取消儲存檔案編輯檢視說明' +
  '這個們來時後過還發現實際應該電腦溫度壓力記憶體執行緒程序員資料數量級別類型態勢' +
  '開啟資料夾磁碟機網頁瀏覽器應用程式集區間隔離' +
  '無法為與從對於該當內容標準確認機動態虛擬實體';
const TRAD_SET = new Set(TRAD_ONLY.split(''));

/**
 * 用简体界面自身反向过滤候选字。
 *
 * 手工维护繁体字表一定会出错（「用」在「應用」里被误收录，
 * 结果「占用 73%」被判成繁体残留）。这里直接拿简体快照当语料：
 * 简体界面里出现过的字，就不可能是「简体不用的字形」。
 */
let runtimeTradSet = TRAD_SET;
function refineTradSet(zhSnapshot) {
  const seen = new Set();
  for (const o of zhSnapshot) for (const ch of o.t) seen.add(ch);
  const refined = new Set();
  for (const ch of TRAD_SET) if (!seen.has(ch)) refined.add(ch);
  const dropped = [...TRAD_SET].filter((c) => seen.has(c));
  if (dropped.length) console.log(`  （从繁体字表剔除简体界面也在用的字：${dropped.join('')}）`);
  runtimeTradSet = refined;
}
const KANA = /[\u3040-\u309f\u30a0-\u30ff]/;
const HANGUL = /[\uac00-\ud7af\u1100-\u11ff]/;

const SNAP = (pg) => `(() => {
  const root = document.getElementById('page-${pg}');
  if (!root) return [];
  const o = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  let n;
  while ((n = w.nextNode())) {
    const t = n.nodeValue.trim();
    if (t) o.push(t);
  }
  return o;
})()`;

async function snapAll() {
  const out = [];
  for (const pg of PAGE_IDS) {
    const list = await ev(SNAP(pg));
    (list || []).forEach((t) => out.push({ pg, t }));
  }
  return out;
}

/** 切回简体后，找出仍属于外语的文本 */
function foreignLeft(items) {
  return items.filter((o) => {
    const t = o.t;
    if (KANA.test(t) || HANGUL.test(t)) return true;
    for (const ch of t) if (runtimeTradSet.has(ch)) return true;
    return false;
  });
}

let pass = 0, fail = 0;
const ok = (n, c, extra = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${extra ? '  → ' + extra : ''}`); };

await ev(`window.I18N.setLang('zh-CN')`);
await wait(700);
const pristine = await snapAll();
refineTradSet(pristine);
const baselineForeign = foreignLeft(pristine);
console.log(`\n基准：${pristine.length} 条文本，残留外语 ${baselineForeign.length} 条\n`);

const LANGS = ['zh-TW', 'en', 'ko', 'ja'];
console.log('=== 往返测试（切过去再切回简体，检查是否残留外语） ===');
for (const lang of LANGS) {
  await ev(`window.I18N.setLang(${JSON.stringify(lang)})`);
  await wait(700);
  const mid = await snapAll();
  await ev(`window.I18N.setLang('zh-CN')`);
  await wait(800);
  const back = await snapAll();

  const left = foreignLeft(back);
  // 减去基准里本来就有的（如语言名称「繁體中文」本身）
  const baseKeys = new Set(baselineForeign.map((o) => o.t));
  const real = left.filter((o) => !baseKeys.has(o.t));

  ok(`${lang} → zh-CN`, real.length === 0, real.length ? `${real.length} 条残留` : '干净');
  real.slice(0, 5).forEach((o) => console.log(`       [${o.pg}] ${o.t.slice(0, 70)}`));
  console.log(`       （该语言下共 ${mid.length} 条文本）`);
}

console.log('\n=== 连续切换链路 ===');
for (const l of ['ja', 'en', 'ko', 'zh-TW', 'ja', 'en']) {
  await ev(`window.I18N.setLang(${JSON.stringify(l)})`);
  await wait(350);
}
await ev(`window.I18N.setLang('zh-CN')`);
await wait(900);
const chain = await snapAll();
const baseKeys = new Set(baselineForeign.map((o) => o.t));
const chainLeft = foreignLeft(chain).filter((o) => !baseKeys.has(o.t));
ok('ja→en→ko→zh-TW→ja→en→zh-CN', chainLeft.length === 0, chainLeft.length ? `${chainLeft.length} 条残留` : '干净');
chainLeft.slice(0, 6).forEach((o) => console.log(`       [${o.pg}] ${o.t.slice(0, 70)}`));

console.log(`\n-------- ${pass} passed, ${fail} failed --------`);
ws.close();
process.exit(fail ? 1 : 0);
