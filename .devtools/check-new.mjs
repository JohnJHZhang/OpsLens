import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const htmlPath = path.join(root, 'renderer', 'index.html');
const mockSrc = fs.readFileSync(path.join(__dirname, 'mock.js'), 'utf8');

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1180, height: 880 } });
const errors = [];
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('CONSOLE: ' + m.text()); });

await page.addInitScript({ content: mockSrc });
await page.goto('file:///' + htmlPath.replace(/\\/g, '/') + '#win');
await page.waitForTimeout(2600);

const out = [];
const log = (s) => { out.push(s); console.log(s); };
const txt = async (sel) => (await page.locator(sel).first().textContent() || '').trim();

/* ---------- 系统页：核心与内存 ---------- */
log('=== 系统页 ===');
await page.click('.nav-item[data-page="system"]');
await page.waitForTimeout(1200);
log('核心单元格数: ' + await page.locator('#core-grid .core-cell').count());
log('核心 meta: ' + await txt('#core-meta'));
log('核心前3: ' + JSON.stringify(await page.$$eval('#core-grid .core-cell', els =>
  els.slice(0, 3).map(e => e.textContent.replace(/\s+/g, ' ').trim()))));
log('内存 meta: ' + await txt('#mem-meta'));
log('插槽数: ' + await page.locator('#mem-detail .slot').count());
log('插槽内容: ' + JSON.stringify(await page.$$eval('#mem-detail .slot', els =>
  els.map(e => e.textContent.replace(/\s+/g, ' ').trim()))));
await page.screenshot({ path: path.join(root, 'shots', 'n1-system.png'), fullPage: true });

/* ---------- 网络页 ---------- */
log('\n=== 网络页 ===');
await page.click('.nav-item[data-page="network"]');
await page.waitForTimeout(1600);
log('下行速率: ' + await txt('#rate-down'));
log('上行速率: ' + await txt('#rate-up'));
log('速率走势 path: ' + await page.locator('#spark-rate path').count());
log('无线评分: ' + await txt('#wifi-score'));
log('无线等级: ' + await txt('#wifi-grade'));
log('无线摘要: ' + (await txt('#wifi-summary')).slice(0, 70));
log('质量因子: ' + JSON.stringify(await page.$$eval('#wifi-factors .factor', els =>
  els.map(e => e.textContent.replace(/\s+/g, ' ').trim()))));
log('射频单元格: ' + await page.locator('#rf-grid .rf-cell').count());
log('射频内容: ' + JSON.stringify(await page.$$eval('#rf-grid .rf-cell', els =>
  els.map(e => {
    const l = e.querySelector('.rf-label').textContent.trim();
    const v = e.querySelector('.rf-value').textContent.trim();
    return l + '=' + v;
  }))));
log('异常条目: ' + await page.locator('#wifi-issues .issue-item').count());
log('异常标题: ' + JSON.stringify(await page.$$eval('#wifi-issues .issue-title', els => els.map(e => e.textContent.trim()))));
log('日志条数: ' + await page.locator('#log-list .log-row').count());
log('日志首条: ' + (await page.locator('#log-list .log-row').first().textContent() || '').replace(/\s+/g, ' ').trim().slice(0, 70));

// 频谱：2.4G
await page.click('#btn-scan-spectrum');
await page.waitForTimeout(1200);
log('频谱 rect 数(2.4G): ' + await page.locator('#spectrum-wrap .spectrum rect').count());
log('频谱轴: ' + (await txt('#spectrum-wrap .spectrum-axis')).replace(/\s+/g, ' ').trim());
await page.screenshot({ path: path.join(root, 'shots', 'n2-network-24.png'), fullPage: true });

// 切换到 5G
await page.click('#band-switch button[data-band="5"]');
await page.waitForTimeout(800);
log('频谱 rect 数(5G): ' + await page.locator('#spectrum-wrap .spectrum rect').count());
log('频谱轴(5G): ' + (await txt('#spectrum-wrap .spectrum-axis')).replace(/\s+/g, ' ').trim());
await page.screenshot({ path: path.join(root, 'shots', 'n3-network-5g.png'), fullPage: true });

/* ---------- 显示页 ---------- */
log('\n=== 显示页 ===');
await page.click('.nav-item[data-page="display"]');
await page.waitForTimeout(1200);
log('显示器条目: ' + await page.locator('#display-list .display-item').count());
log('显示器信息: ' + JSON.stringify(await page.$$eval('#display-list .display-item', els =>
  els.map(e => e.textContent.replace(/\s+/g, ' ').trim()))));
log('显卡条目: ' + await page.locator('#gpu-list > div').count());
log('测试按钮: ' + await page.locator('.test-btn').count());
await page.screenshot({ path: path.join(root, 'shots', 'n4-display.png'), fullPage: true });

// 测试全屏层
await page.locator('.test-btn[data-test="red"]').click();
await page.waitForTimeout(500);
const layerShown = await page.locator('#screen-test-layer.show').count();
log('测试层显示: ' + (layerShown > 0));
log('测试层提示: ' + await txt('#stl-hint'));
await page.screenshot({ path: path.join(root, 'shots', 'n5-screentest.png') });
await page.keyboard.press('Escape');
await page.waitForTimeout(400);
log('Esc 后已关闭: ' + (await page.locator('#screen-test-layer.show').count()) === 0);

// 网格测试
await page.locator('.test-btn[data-test="grid"]').click();
await page.waitForTimeout(400);
log('网格模式: ' + (await page.locator('#screen-test-layer.grid-mode').count() > 0));
await page.keyboard.press('Escape');
await page.waitForTimeout(300);

/* ---------- 布局审计 ---------- */
log('\n=== 布局审计 ===');
for (const p of ['overview', 'network', 'system', 'display', 'report', 'settings']) {
  await page.click(`.nav-item[data-page="${p}"]`);
  await page.waitForTimeout(p === 'system' ? 1100 : 600);
  const r = await page.evaluate(() => {
    const c = document.getElementById('content');
    const issues = [];
    [...document.querySelectorAll('.page.active *')].forEach((el) => {
      // SVG 内部元素（text/tspan 等）的 scrollHeight 不可靠，不参与裁剪判定
      const inSvg = el.ownerSVGElement || el.tagName.toLowerCase() === 'svg';
      const rect = el.getBoundingClientRect();
      const cr = c.getBoundingClientRect();
      if (!inSvg && rect.width > 0 && rect.right > cr.right + 3) {
        issues.push(`超出右边界: <${el.tagName.toLowerCase()} class="${String(el.className).slice(0, 40)}">`);
      }
      if (!inSvg && el.children.length === 0 && el.textContent.trim()
          && el.scrollHeight > el.clientHeight + 2 && el.clientHeight > 0) {
        issues.push(`高度裁剪: "${el.textContent.trim().slice(0, 18)}"`);
      }
    });
    return { overflow: c.scrollWidth > c.clientWidth + 2, issues: issues.slice(0, 5) };
  });
  log(`  [${p}] 溢出=${r.overflow} ${r.issues.length ? '✗ ' + r.issues.join('; ') : '✓'}`);
}

log('\n=== JS 错误 ===');
log(errors.length ? errors.join('\n') : '无');

fs.writeFileSync(path.join(root, 'new-features-report.txt'), out.join('\n'), 'utf8');
await browser.close();
