import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const htmlPath = path.join(root, 'renderer', 'index.html');
const mockSrc = fs.readFileSync(path.join(__dirname, 'mock.js'), 'utf8');

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1180, height: 820 }, deviceScaleFactor: 1 });

const errors = [];
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('CONSOLE: ' + m.text()); });

// 先注入 mock，再加载页面，保证 app.js 执行时 window.opslens 已存在
await page.addInitScript({ content: mockSrc });
await page.goto('file:///' + htmlPath.replace(/\\/g, '/'));
await page.waitForTimeout(2500);

const out = [];
const log = (s) => { out.push(s); console.log(s); };

const txt = async (sel) => (await page.locator(sel).first().textContent() || '').trim();

log('=== 总览页 ===');
log('健康分: ' + await txt('#score-num'));
log('等级: ' + await txt('#score-grade'));
log('现象: ' + await txt('#c-phenomenon'));
log('归因: ' + await txt('#c-attribution'));
log('建议: ' + await txt('#c-advice'));
log('解释: ' + await txt('#hero-explain'));
log('层级: ' + JSON.stringify(await page.$$eval('#layers .layer', els => els.map(e => ({
  id: e.dataset.layer,
  cls: e.className.replace('layer ', ''),
  val: e.querySelector('.layer-val').textContent,
  name: e.querySelector('.layer-name').textContent
})))));
log('CPU: ' + await txt('#v-cpu') + ' | MEM: ' + await txt('#v-mem') + ' | DISK: ' + await txt('#v-disk') + ' | TEMP: ' + await txt('#v-temp'));
log('待办数: ' + await page.locator('#todo-list .todo').count());
log('待办标题: ' + JSON.stringify(await page.$$eval('#todo-list .todo-title', e => e.map(x => x.textContent.trim()))));
log('待办按钮: ' + JSON.stringify(await page.$$eval('#todo-list .todo-act button', e => e.map(x => x.textContent.trim()))));
log('圆环 offset: ' + await page.getAttribute('#ring-bar', 'style'));
log('侧栏底: ' + await txt('#foot-text'));
log('页头: ' + await txt('#ov-desc'));

// 布局溢出检查
const overflow = await page.evaluate(() => {
  const c = document.getElementById('content');
  const rects = [...document.querySelectorAll('#page-overview .card, #page-overview .hero, #page-overview .metric')]
    .map(el => ({ w: Math.round(el.getBoundingClientRect().width), left: Math.round(el.getBoundingClientRect().left) }));
  return { scrollW: c.scrollWidth, clientW: c.clientWidth, hasHOverflow: c.scrollWidth > c.clientWidth + 2, cards: rects.slice(0, 4) };
});
log('布局: ' + JSON.stringify(overflow));

await page.screenshot({ path: path.join(root, 'shots', 'p1-overview.png'), fullPage: true });

log('\n=== 网络页 ===');
await page.click('.nav-item[data-page="network"]');
await page.waitForTimeout(900);
log('层详情数: ' + await page.locator('#layer-details .layer-detail').count());
log('层标题: ' + JSON.stringify(await page.$$eval('#layer-details .ld-name', e => e.map(x => x.textContent.trim()))));
// 展开 L4 查看路由表
await page.locator('#layer-details .layer-detail[data-layer="L4"] .ld-head').click();
await page.waitForTimeout(500);
const hopCount = await page.locator('#layer-details .layer-detail[data-layer="L4"] .hop').count();
log('L4 路由行数: ' + hopCount);
const nodeRows = await page.$$eval('#layer-details .layer-detail[data-layer="L4"] table.data tbody tr', e => e.map(x => x.textContent.replace(/\s+/g, ' ').trim()));
log('L4 节点表: ' + JSON.stringify(nodeRows));
await page.screenshot({ path: path.join(root, 'shots', 'p2-network.png'), fullPage: true });

log('\n=== 系统页 ===');
await page.click('.nav-item[data-page="system"]');
await page.waitForTimeout(1200);
log('进程行数: ' + await page.locator('#proc-body tr').count());
log('首进程行: ' + (await page.locator('#proc-body tr').first().textContent() || '').replace(/\s+/g, ' ').trim());
log('磁盘项: ' + await page.locator('#disk-list > div').count());
log('磁盘 meta: ' + await txt('#disk-meta'));
log('CPU 曲线 path: ' + await page.locator('#spark-cpu path').count() + ' | MEM 曲线 path: ' + await page.locator('#spark-mem path').count());
const diskBars = await page.$$eval('#disk-list > div', els => els.map(e => e.textContent.replace(/\s+/g, ' ').trim()));
log('磁盘明细: ' + JSON.stringify(diskBars));
await page.click('#btn-load-conn');
await page.waitForTimeout(700);
log('连接表行: ' + await page.locator('#conn-body table.data tbody tr').count());
await page.screenshot({ path: path.join(root, 'shots', 'p3-system.png'), fullPage: true });

log('\n=== 诊断包页 ===');
await page.click('.nav-item[data-page="report"]');
await page.waitForTimeout(900);
log('摘要长度: ' + (await txt('#summary-preview')).length);
log('摘要内容: ' + (await txt('#summary-preview')).replace(/\n/g, ' ⏎ ').slice(0, 260));
await page.screenshot({ path: path.join(root, 'shots', 'p4-report.png'), fullPage: true });

log('\n=== 设置页 ===');
await page.click('.nav-item[data-page="settings"]');
await page.waitForTimeout(600);
log('设备信息: ' + (await txt('#device-info')).replace(/\s+/g, ' '));
await page.screenshot({ path: path.join(root, 'shots', 'p5-settings.png'), fullPage: true });

log('\n=== 交互：待办动作弹层 ===');
await page.click('.nav-item[data-page="overview"]');
await page.waitForTimeout(600);
await page.locator('#todo-list .todo-act button').first().click();
await page.waitForTimeout(500);
const sheetVisible = await page.locator('#sheet-mask.show').count();
log('弹层显示: ' + (sheetVisible > 0));
if (sheetVisible > 0) {
  log('弹层标题: ' + await txt('#sheet-title'));
  log('弹层描述: ' + await txt('#sheet-desc'));
  log('弹层行: ' + JSON.stringify(await page.$$eval('#sheet-rows .sheet-row', e => e.map(x => x.textContent.replace(/\s+/g, ' ').trim()))));
  await page.screenshot({ path: path.join(root, 'shots', 'p6-sheet.png') });
  await page.click('#sheet-cancel');
}

log('\n=== 错误 ===');
log(errors.length ? errors.join('\n') : '无 JS 错误');

fs.writeFileSync(path.join(root, 'ui-report.txt'), out.join('\n'), 'utf8');
await browser.close();
