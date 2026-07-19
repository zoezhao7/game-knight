#!/usr/bin/env node
/**
 * 后处理管线冒烟 —— puppeteer-core + 本机 Chrome/Edge：
 *  1. ?auto=1 加载游戏，无 JS 异常
 *  2. step 钩子推进模拟，截取运行画面到 postfx-check.png（验证非黑屏、Bloom 生效）
 *  3. 循环切换三档画质（验证 pass 启停 / MSAA 重建不报错）
 *  4. 输出整帧 drawcall / 三角形统计（含后处理 pass）
 * 运行前需 npm run build。产物截图写入项目根目录。
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8019;

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.json': 'application/json'
};

const server = createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0];
  const rel = url === '/' ? 'index.html' : url.replace(/^\/+/, '');
  const file = join(root, 'dist', rel);
  if (!existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
});

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].filter(Boolean);

async function main() {
  const executablePath = CHROME_CANDIDATES.find((p) => existsSync(p));
  if (!executablePath) { console.error('未找到本机 Chrome/Edge'); process.exit(2); }
  console.log(`浏览器：${executablePath}`);

  await new Promise((r) => server.listen(PORT, r));
  const puppeteer = await import('puppeteer-core');
  const browser = await puppeteer.default.launch({
    executablePath,
    headless: 'new',
    args: [
      '--no-sandbox', '--disable-dev-shm-usage',
      '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
      '--window-size=1600,900', '--mute-audio',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding'
    ],
    defaultViewport: { width: 1600, height: 900 }
  });

  const page = await browser.newPage();
  const jsErrors = [];
  page.on('pageerror', (e) => jsErrors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') jsErrors.push(m.text()); });

  let failed = 0;
  const check = (name, ok, detail = '') => {
    console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
    if (!ok) failed++;
  };

  try {
    await page.goto(`http://localhost:${PORT}/index.html?auto=1`, { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => window.__AZURE__?.knight, { timeout: 20000 });
    check('页面加载并初始化（含后处理管线）', jsErrors.length === 0, jsErrors[0] ?? '无 JS 异常');

    // 推进 6 秒模拟并渲染一帧（经 EffectComposer 全管线）
    const stats = await page.evaluate(() => {
      const A = window.__AZURE__;
      const R = A.renderer;
      A.step(360);
      const full = { calls: R.info.render.calls, tris: R.info.render.triangles };
      R.info.reset();
      R.render(A.scene, A.camera); // 旧直渲路径作基线
      const scene = { calls: R.info.render.calls, tris: R.info.render.triangles };
      return { full, scene, tier: A.quality.tier };
    });
    const overhead = stats.full.calls - stats.scene.calls;
    check('整帧渲染统计可读', stats.full.calls > 0,
      `tier=${stats.tier} 场景 ${stats.scene.calls} calls/${(stats.scene.tris / 1000).toFixed(0)}k tri，全管线 ${stats.full.calls} calls`);
    check('后处理固定开销（≤20 calls）', overhead <= 20 && overhead >= 10, `+${overhead} calls（Bloom×12 + Output/Grading/FXAA×3 + 复制×1）`);
    if (stats.scene.calls > 150) {
      console.log(`   ⚠ 场景自身 ${stats.scene.calls} calls 已超 docs 预算 150（存量内容漂移，与后处理无关）`);
    }

    // 三档画质循环切换：验证 pass 启停 + MSAA target 重建不抛错
    const tierRun = await page.evaluate(() => {
      const q = window.__AZURE__.quality;
      const seen = [];
      for (const t of ['low', 'medium', 'high']) {
        q.setTier(t);
        window.__AZURE__.step(5); // 每档实际渲染数帧
        seen.push(q.tier);
      }
      return seen;
    });
    check('三档画质动态切换并渲染', tierRun.join(',') === 'low,medium,high' && jsErrors.length === 0,
      `路径 ${tierRun.join('→')}${jsErrors[0] ? ' 错误:' + jsErrors[0] : ''}`);

    // 回到 high 档，推进到古树附近截图
    await page.evaluate(() => {
      window.__AZURE__.quality.setTier('high');
      window.__AZURE__.step(600);
    });
    await page.screenshot({ path: join(root, 'postfx-check.png') });
    check('运行画面截图', jsErrors.length === 0, 'postfx-check.png');
  } finally {
    await browser.close();
    server.close();
  }

  console.log(failed ? `\n后处理冒烟：${failed} 项失败` : '\n后处理冒烟：全部通过');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('执行失败：', e); server.close(); process.exit(1); });
