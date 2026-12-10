import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const htmlPath = path.join(root, 'renderer', 'index.html');
const mockSrc = fs.readFileSync(path.join(__dirname, 'mock.js'), 'utf8');

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1320, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('CONSOLE: ' + m.text()); });

await page.addInitScript({ content: mockSrc });
await page.goto('file:///' + htmlPath.replace(/\\/g, '/') + '#win');
await page.waitForTimeout(2600);

const out = [];
const log = (s) => { out.push(s); console.log(s); };
const txt = async (sel) => (await page.locator(sel).first().textContent() || '').trim();

log('=== 进入网络页（应自动扫描） ===');
await page.click('.nav-item[data-page="network"]');
await page.waitForTimeout(3000);

log('本机 meta: ' + await txt('#local-meta'));
log('本机信息格数: ' + await page.locator('#local-grid .local-cell').count());
log('本机信息: ' + JSON.stringify(await page.$$eval('#local-grid .local-cell', els =>
  els.map(e => {
    const l = e.querySelector('.local-label')?.textContent.trim();
    const v = e.querySelector('.local-value')?.textContent.trim();
    const h = e.querySelector('.local-hint')?.textContent.trim();
    return `${l}=${v}${h ? '(' + h + ')' : ''}`;
  }))));

log('\n【自动扫描验证】');
log('自动扫描徽标: ' + await txt('#scan-live'));
log('频谱柱数(自动): ' + await page.locator('#spectrum-wrap .spectrum-chart path').count());
log('频谱尺寸类: ' + await page.getAttribute('#spectrum-wrap .spectrum-chart', 'class'));
log('扫描时间标注: ' + await txt('#spectrum-note'));
log('无线评分(自动带出): ' + await txt('#wifi-score') + ' ' + await txt('#wifi-grade'));
log('射频项(自动带出): ' + await page.locator('#rf-grid .rf-cell').count());

/* 频谱尺寸切换 */
log('\n【频谱尺寸切换】');
const svgBefore = await page.evaluate(() => {
  const s = document.querySelector('#spectrum-wrap .spectrum-chart');
  return { cls: s.className.baseVal || s.className, vbH: s.viewBox.baseVal.height, cssH: Math.round(s.getBoundingClientRect().height) };
});
log('放大档: ' + JSON.stringify(svgBefore));

await page.click('#spectrum-size button[data-size="normal"]');
await page.waitForTimeout(700);
const svgAfter = await page.evaluate(() => {
  const s = document.querySelector('#spectrum-wrap .spectrum-chart');
  return { cls: s.className.baseVal || s.className, vbH: s.viewBox.baseVal.height, cssH: Math.round(s.getBoundingClientRect().height) };
});
log('标准档: ' + JSON.stringify(svgAfter));
log('尺寸确实变化: ' + (svgBefore.cssH !== svgAfter.cssH || svgBefore.vbH !== svgAfter.vbH));

await page.click('#spectrum-size button[data-size="large"]');
await page.waitForTimeout(600);

/* 频段切换后柱数 */
for (const band of ['2.4', '5', '6']) {
  await page.click(`#band-switch button[data-band="${band}"]`);
  await page.waitForTimeout(600);
  const bars = await page.locator('#spectrum-wrap .spectrum-chart path').count();
  const axisCount = await page.locator('#spectrum-wrap .spectrum-axis').count();
  const axis = axisCount > 0 ? await txt('#spectrum-wrap .spectrum-axis') : '(无该频段数据，显示空状态)';
  log(`${band}G: 柱 ${bars} | ${axis.replace(/\s+/g, ' ')}`);
}

/* 重新扫描按钮 */
log('\n【手动重新扫描】');
await page.click('#btn-scan-spectrum');
await page.waitForTimeout(3600);
log('重扫后柱数: ' + await page.locator('#spectrum-wrap .spectrum-chart path').count());
log('重扫时间: ' + await txt('#spectrum-note'));

/* 窗口尺寸验证 */
log('\n【窗口与布局】');
const vp = await page.evaluate(() => ({
  inner: { w: window.innerWidth, h: window.innerHeight },
  contentW: Math.round(document.getElementById('content').getBoundingClientRect().width),
  scrollW: document.getElementById('content').scrollWidth,
  clientW: document.getElementById('content').clientWidth
}));
log('视口: ' + JSON.stringify(vp));
log('横向溢出: ' + (vp.scrollW > vp.clientW + 2));

/* 全页布局审计 */
log('\n【全页布局审计】');
for (const p of ['overview', 'network', 'system', 'display', 'report', 'settings']) {
  await page.click(`.nav-item[data-page="${p}"]`);
  await page.waitForTimeout(p === 'network' ? 2600 : 700);
  const r = await page.evaluate(() => {
    const c = document.getElementById('content');
    const issues = [];
    [...document.querySelectorAll('.page.active *')].forEach((el) => {
      const inSvg = el.ownerSVGElement || el.tagName.toLowerCase() === 'svg';
      const rect = el.getBoundingClientRect();
      const cr = c.getBoundingClientRect();
      if (!inSvg && rect.width > 0 && rect.right > cr.right + 3) {
        issues.push(`超右边界:<${el.tagName.toLowerCase()}>`);
      }
      if (!inSvg && el.children.length === 0 && el.textContent.trim()
          && el.scrollHeight > el.clientHeight + 2 && el.clientHeight > 0) {
        issues.push(`高度裁剪:"${el.textContent.trim().slice(0, 14)}"`);
      }
    });
    return { overflow: c.scrollWidth > c.clientWidth + 2, issues: issues.slice(0, 4) };
  });
  log(`  [${p}] 溢出=${r.overflow} ${r.issues.length ? '✗ ' + r.issues.join('; ') : '✓'}`);
}

await page.click('.nav-item[data-page="network"]');
await page.waitForTimeout(2600);
await page.screenshot({ path: path.join(root, 'shots', 'w1-network-full.png'), fullPage: true });

log('\n=== JS 错误 ===');
log(errors.length ? errors.join('\n') : '无');

fs.writeFileSync(path.join(root, 'wifi-auto-report.txt'), out.join('\n'), 'utf8');
await browser.close();
