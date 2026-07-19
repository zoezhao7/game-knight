import './ui/styles.css';
import { Game } from './core/Game';

/** 入口 —— 装配游戏，收起启动画面。 */
const container = document.getElementById('app');
if (!container) throw new Error('#app container missing');

try {
  new Game(container);
} catch (err) {
  const boot = document.getElementById('boot-loading');
  if (boot) {
    boot.innerHTML = `<p style="max-width:70%;color:#b04040;font-size:13px;line-height:1.6">⚠ 3D 初始化失败：${err instanceof Error ? err.message : String(err)}</p>`;
  }
  throw err;
}

const boot = document.getElementById('boot-loading');
if (boot) {
  requestAnimationFrame(() => boot.classList.add('done'));
  setTimeout(() => boot.remove(), 800);
}
