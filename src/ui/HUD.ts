import { Vector3, type Camera } from 'three';
import type { PerfSample } from '../core/Quality';
import { KNIGHT, type QualityTier } from '../config/balance';

/**
 * HUD 与全屏界面 —— DOM 覆盖层（目标/状态/交互提示/性能/开始/结算/帮助）。
 * 对应移植工程中的 uGUI Canvas，此处为原生 DOM + CSS（零框架）。
 */
export interface HudCallbacks {
  onStart: () => void;
  onRestart: () => void;
  onCycleQuality: () => QualityTier;
  onToggleMute: () => boolean;
  onScreenshot: () => void;
}

const TIER_LABEL: Record<QualityTier, string> = { high: '高', medium: '中', low: '低' };
/** 耐力上限（数值显示与旧比例还原用） */
const STAMINA_MAX = KNIGHT.staminaMax;
/** 低耐力变色阈值（与力竭恢复阈值一致：低于 30% 转琥珀色） */
const STAMINA_LOW = KNIGHT.staminaRecoverAt;

/* ———— 目标指引指示器参数（本模块自管） ———— */
/** 目标在视野内且距离小于该值（米）时隐藏箭头（玩家已能直接看到目标） */
const OI_HIDE_DIST = 60;
/** 屏幕边缘安全边距（px）：箭头定位在"中心→目标"射线与内缩矩形边的交点 */
const OI_EDGE_MARGIN = 40;
/** 距离标签自箭头向屏幕中心的内移量（px），保证贴边时文字不被裁切 */
const OI_LABEL_OFFSET = 24;

/**
 * Game.ts 暴露的协作句柄（window.__AZURE__）中本模块消费的子集。
 * knightPos / getObjectivePos 由其他代理补充；此处仅防御性读取，缺失即静默降级。
 */
interface AzureHandle {
  camera?: Camera;
  knightPos?: { x: number; y: number; z: number };
  getObjectivePos?: () => { x: number; y: number; z: number } | null;
}

/** 指示器投影复用的临时向量（避免每帧分配） */
const TMP_VIEW = new Vector3();
const TMP_NDC = new Vector3();

export class HUD {
  private root: HTMLDivElement;
  private objMain!: HTMLElement;
  private objSide!: HTMLElement;
  private staminaRow!: HTMLElement;
  private staminaFill!: HTMLElement;
  private staminaLabel!: HTMLElement;
  private staminaValue!: HTMLElement;
  private prevStaminaNorm = 1;
  private prevExhausted = false;
  /** Game.ts 现状调用为 stamina/100（硬编码旧上限）：上限提高后 v01>1，据此锁定旧比例 */
  private staminaLegacy100 = false;
  private shardCount!: HTMLElement;
  private shardNeed!: HTMLElement;
  private prompt!: HTMLElement;
  private promptText!: HTMLElement;
  private promptRing!: HTMLElement;
  private toastEl!: HTMLElement;
  private perfLine!: HTMLElement;
  private vignette!: HTMLElement;
  private startScreen!: HTMLElement;
  private winScreen!: HTMLElement;
  private helpScreen!: HTMLElement;
  private toastTimer = 0;
  private qualityBtn!: HTMLButtonElement;
  private muteBtn!: HTMLButtonElement;
  private objIndicator!: HTMLElement;
  private oiArrow!: HTMLElement;
  private oiDist!: HTMLElement;

  constructor(private cb: HudCallbacks) {
    this.root = document.createElement('div');
    this.root.className = 'hud hidden';
    document.body.appendChild(this.root);
    this.build();

    // 任务B：拾取晶簇 → 计数弹跳（'azure-pickup' CustomEvent 由其他代理派发）
    window.addEventListener('azure-pickup', this.onShardPickup);
    // 任务A：目标指引 —— rAF 自驱动轮询 __AZURE__ 句柄，HUD 自己拉数据，不改 Game.ts
    const tick = (): void => {
      this.updateObjectiveIndicator();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  private el(tag: string, className: string, parent: HTMLElement, html = ''): HTMLElement {
    const e = document.createElement(tag);
    e.className = className;
    if (html) e.innerHTML = html;
    parent.appendChild(e);
    return e;
  }

  private build(): void {
    // 目标卡
    const obj = this.el('div', 'objective-card glass', this.root);
    this.el('div', 'obj-title', obj, '当前目标');
    this.objMain = this.el('div', 'obj-main', obj);
    this.objSide = this.el('div', 'obj-side', obj);

    // 状态面板
    const status = this.el('div', 'status-panel glass', this.root);
    const stRow = this.el('div', 'stamina-row', status);
    this.staminaRow = stRow;
    this.staminaLabel = this.el('span', 'stamina-label', stRow, '耐力');
    const bar = this.el('div', 'stamina-bar', stRow);
    this.staminaFill = this.el('div', 'stamina-fill', bar);
    this.staminaValue = this.el('span', 'stamina-value', stRow, `${STAMINA_MAX}/${STAMINA_MAX}`);
    // 抖动动画播完后清理类，便于下次进入力竭时重新触发
    stRow.addEventListener('animationend', () => stRow.classList.remove('shake'));
    const shRow = this.el('div', 'shard-row', status);
    this.el('span', 'shard-icon', shRow);
    this.shardCount = this.el('span', 'shard-count', shRow, '0');
    this.shardNeed = this.el('span', 'shard-need', shRow);
    // 弹跳动画播完后清理类，便于下次拾取时重新触发
    this.shardCount.addEventListener('animationend', () => this.shardCount.classList.remove('pop'));

    // 交互提示
    this.prompt = this.el('div', 'interact-prompt glass', this.root);
    this.promptRing = this.el('div', 'progress-ring', this.prompt);
    this.promptText = this.el('span', '', this.prompt);
    this.el('span', 'key-cap', this.prompt, 'E');

    // 提示气泡
    this.toastEl = this.el('div', 'toast glass', this.root);

    // 右上
    const tr = this.el('div', 'top-right', this.root);
    this.perfLine = this.el('div', 'perf-line glass', tr, '-- FPS');
    const btnRow = this.el('div', 'button-row', tr);
    this.qualityBtn = this.mkBtn(btnRow, '画质·高', () => {
      const t = this.cb.onCycleQuality();
      this.qualityBtn.textContent = `画质·${TIER_LABEL[t]}`;
    });
    this.muteBtn = this.mkBtn(btnRow, '音效·开', () => {
      const muted = this.cb.onToggleMute();
      this.muteBtn.textContent = muted ? '音效·关' : '音效·开';
    });
    this.mkBtn(btnRow, '📷 截图', () => this.cb.onScreenshot());
    this.mkBtn(btnRow, '？ 帮助', () => this.toggleHelp());

    this.vignette = this.el('div', 'speed-vignette', this.root);

    // 目标指引：屏幕边缘方向箭头 + 距离标签（默认隐藏，由 rAF 轮询驱动）
    this.objIndicator = this.el('div', 'obj-indicator hidden', this.root);
    this.oiArrow = this.el('div', 'oi-arrow', this.objIndicator);
    this.oiDist = this.el('div', 'oi-dist', this.objIndicator, '0m');

    this.buildStartScreen();
    this.buildWinScreen();
    this.buildHelpScreen();
  }

  private mkBtn(parent: HTMLElement, label: string, onClick: () => void): HTMLButtonElement {
    const b = document.createElement('button');
    b.className = 'hud-btn';
    b.textContent = label;
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    parent.appendChild(b);
    return b;
  }

  private buildStartScreen(): void {
    this.startScreen = document.createElement('div');
    this.startScreen.className = 'screen';
    this.startScreen.innerHTML = `
      <div class="start-card glass">
        <div class="start-info">
          <div class="game-title">苍蓝骑士 · 古树之心</div>
          <div class="game-subtitle">AZURE KNIGHT · HEART OF THE ANCIENT TREE</div>
          <p class="story-text">
            魔法森林的心脏——千年古树正在熄灭。身为苍蓝骑士，驾驭机械战马「银霆」穿行白昼森林，
            收集能量晶簇、点亮三座祭坛、净化沿途腐蚀，赶在光芒散尽前重燃古树之心。
          </p>
          <div class="controls-grid">
            <span class="key-cap">W / ↑</span><span>策马前行（S 勒马）</span>
            <span class="key-cap">A / D</span><span>转向</span>
            <span class="key-cap">Shift</span><span>全力奔驰（消耗耐力）</span>
            <span class="key-cap">Space</span><span>跳跃</span>
            <span class="key-cap">E</span><span>长按互动：充能祭坛 / 净化腐蚀 / 重燃树心</span>
          </div>
          <button class="start-btn">出 发</button>
        </div>
        <figure class="draft-figure">
          <img src="./assets/character-draft.png" alt="角色设计草稿" />
          <figcaption>角色原型 · 玩家手绘草稿</figcaption>
        </figure>
      </div>`;
    document.body.appendChild(this.startScreen);
    this.startScreen.querySelector('.start-btn')!.addEventListener('click', () => {
      this.startScreen.classList.add('hidden');
      this.root.classList.remove('hidden');
      this.cb.onStart();
    });
  }

  private buildWinScreen(): void {
    this.winScreen = document.createElement('div');
    this.winScreen.className = 'screen hidden';
    document.body.appendChild(this.winScreen);
  }

  private buildHelpScreen(): void {
    this.helpScreen = document.createElement('div');
    this.helpScreen.className = 'screen hidden';
    this.helpScreen.innerHTML = `
      <div class="help-card glass">
        <h3>操作说明</h3>
        <div class="controls-grid">
          <span class="key-cap">W A S D</span><span>移动 / 转向</span>
          <span class="key-cap">Shift</span><span>奔驰（耐力条见左下）</span>
          <span class="key-cap">Space</span><span>跳跃</span>
          <span class="key-cap">E</span><span>长按互动</span>
          <span class="key-cap">主线</span><span>集晶簇 → 点亮 3 祭坛 → 重燃树心</span>
          <span class="key-cap">支线</span><span>净化 6 处腐蚀节点，各反哺 1 枚晶簇</span>
        </div>
        <p style="margin-top:14px;font-size:12px;color:#7b8aa5">点击任意处关闭</p>
      </div>`;
    document.body.appendChild(this.helpScreen);
    this.helpScreen.addEventListener('click', () => this.helpScreen.classList.add('hidden'));
  }

  toggleHelp(): void {
    this.helpScreen.classList.toggle('hidden');
  }

  /** 演示模式：跳过开始界面直接进入。 */
  skipStart(): void {
    this.startScreen.classList.add('hidden');
    this.root.classList.remove('hidden');
  }

  showWin(timeSec: number, purified: number, shardsLeft: number): void {
    const mm = Math.floor(timeSec / 60);
    const ss = Math.floor(timeSec % 60).toString().padStart(2, '0');
    this.winScreen.innerHTML = `
      <div class="win-card glass">
        <div class="win-title">古树之心 · 重燃</div>
        <p style="margin-top:10px;font-size:13px;color:#5a6a85">森林的光芒回来了，苍蓝骑士。感谢你的守护。</p>
        <div class="win-stats">
          <div class="win-stat"><div class="num">${mm}:${ss}</div><div class="label">通关用时</div></div>
          <div class="win-stat"><div class="num">${purified}/6</div><div class="label">净化腐蚀</div></div>
          <div class="win-stat"><div class="num">${shardsLeft}</div><div class="label">剩余晶簇</div></div>
        </div>
        <button class="start-btn">再 骑 一 次</button>
      </div>`;
    this.winScreen.classList.remove('hidden');
    this.winScreen.querySelector('.start-btn')!.addEventListener('click', () => this.cb.onRestart());
  }

  setObjective(main: string, side: string): void {
    this.objMain.textContent = main;
    this.objSide.textContent = side;
  }

  /**
   * 耐力条更新。签名保持 Game.ts 现有调用兼容（v01 + exhausted，无新参数）。
   * 注意 Game.ts 现状传入 stamina / 100（硬编码旧上限）：上限提高后 v01 会 >1，
   * 首次观测到即锁定"旧比例"并按 ×100 还原真实值；若调用方日后改为
   * / KNIGHT.staminaMax，v01 恒 ≤1，自动按新比例解析，两种归一化均正确显示。
   */
  setStamina(v01: number, exhausted: boolean): void {
    if (v01 > 1) this.staminaLegacy100 = true;
    const current = this.staminaLegacy100 ? v01 * 100 : v01 * STAMINA_MAX;
    const norm = Math.min(1, Math.max(0, current / STAMINA_MAX));

    this.staminaFill.style.width = `${(norm * 100).toFixed(1)}%`;
    this.staminaValue.textContent = `${Math.round(current)}/${STAMINA_MAX}`;

    // 状态类挂在行容器上（CSS 驱动）：低量琥珀 / 力竭红闪灰化 / 回复流光
    const rising = norm > this.prevStaminaNorm + 0.0004;
    this.staminaRow.classList.toggle('low', !exhausted && norm < STAMINA_LOW);
    this.staminaRow.classList.toggle('exhausted', exhausted);
    this.staminaRow.classList.toggle('regen', rising && !exhausted);

    // 进入力竭瞬间：整条抖动一次（移除类 + 强制回流以重启动画）
    if (exhausted && !this.prevExhausted) {
      this.staminaRow.classList.remove('shake');
      void this.staminaRow.offsetWidth;
      this.staminaRow.classList.add('shake');
    }
    this.staminaLabel.textContent = exhausted ? '力竭' : '耐力';

    this.prevStaminaNorm = norm;
    this.prevExhausted = exhausted;
  }

  setShards(n: number, needText: string): void {
    this.shardCount.textContent = String(n);
    this.shardNeed.textContent = needText;
  }

  /** 任务B：拾取晶簇 → 数字弹跳缩放 + 金色闪光（重触发：移除类 + 强制回流 + 加类） */
  private onShardPickup = (): void => {
    this.shardCount.classList.remove('pop');
    void this.shardCount.offsetWidth;
    this.shardCount.classList.add('pop');
  };

  /**
   * 任务A·目标指引：每帧把任务目标世界坐标投影到屏幕。
   * - 句柄/相机/目标缺失或读取抛错 → 完全隐藏，静默降级（跨代理契约，不报错）；
   * - 目标在视野内且 < OI_HIDE_DIST → 隐藏（玩家已能直接看到）；
   * - 屏外或远处 → 屏幕边缘（留 OI_EDGE_MARGIN 安全边距）显示方向箭头 + 距离。
   */
  private updateObjectiveIndicator(): void {
    const az = (window as unknown as { __AZURE__?: AzureHandle }).__AZURE__;
    const cam = az?.camera;
    if (!az || !cam || typeof az.getObjectivePos !== 'function'
        || !cam.matrixWorldInverse || !cam.projectionMatrix || !cam.position) {
      this.objIndicator.classList.add('hidden');
      return;
    }

    let obj: { x: number; y: number; z: number } | null = null;
    try {
      obj = az.getObjectivePos() ?? null;
    } catch {
      obj = null; // 对端未就绪/异常：静默降级
    }
    if (!obj || ![obj.x, obj.y, obj.z].every(Number.isFinite)) {
      this.objIndicator.classList.add('hidden');
      return;
    }

    // 距离：优先骑士世界坐标（活引用），缺失时退化为相机位置
    const from = az.knightPos ?? cam.position;
    const dist = Math.hypot(obj.x - from.x, obj.y - from.y, obj.z - from.z);

    // 视空间 z>0 ⇒ 目标在相机背后；背后点投影坐标关于中心镜像，取反修正方向
    TMP_VIEW.set(obj.x, obj.y, obj.z).applyMatrix4(cam.matrixWorldInverse);
    const behind = TMP_VIEW.z > 0;
    TMP_NDC.set(obj.x, obj.y, obj.z).project(cam);
    let nx = TMP_NDC.x;
    let ny = TMP_NDC.y;
    if (behind) { nx = -nx; ny = -ny; }

    const onScreen = !behind && Math.abs(nx) <= 1 && Math.abs(ny) <= 1;
    if (onScreen && dist < OI_HIDE_DIST) {
      this.objIndicator.classList.add('hidden');
      return;
    }

    // "屏幕中心→目标"射线 与 内缩 OI_EDGE_MARGIN 的屏幕矩形 求交（NDC 空间）
    const w = window.innerWidth;
    const h = window.innerHeight;
    const bx = 1 - (2 * OI_EDGE_MARGIN) / w;
    const by = 1 - (2 * OI_EDGE_MARGIN) / h;
    let t = Number.POSITIVE_INFINITY;
    if (nx > 1e-6) t = Math.min(t, bx / nx);
    else if (nx < -1e-6) t = Math.min(t, -bx / nx);
    if (ny > 1e-6) t = Math.min(t, by / ny);
    else if (ny < -1e-6) t = Math.min(t, -by / ny);
    if (!Number.isFinite(t)) { nx = 0; ny = 1; t = by; } // 退化方向（目标恰在正中心轴上）：置顶边中点

    const px = ((nx * t + 1) / 2) * w;
    const py = ((1 - ny * t) / 2) * h;
    // 屏幕坐标 y 向下：像素方向为 (nx·w/2, −ny·h/2)
    const angle = Math.atan2(-ny * h, nx * w);

    this.objIndicator.classList.remove('hidden');
    this.oiArrow.style.left = `${px.toFixed(1)}px`;
    this.oiArrow.style.top = `${py.toFixed(1)}px`;
    this.oiArrow.style.transform = `translate(-50%,-50%) rotate(${angle.toFixed(3)}rad)`;

    // 距离标签向屏幕中心内移，保持直立且不被边缘裁切
    const inX = w / 2 - px;
    const inY = h / 2 - py;
    const inLen = Math.hypot(inX, inY) || 1;
    this.oiDist.style.left = `${(px + (inX / inLen) * OI_LABEL_OFFSET).toFixed(1)}px`;
    this.oiDist.style.top = `${(py + (inY / inLen) * OI_LABEL_OFFSET).toFixed(1)}px`;
    this.oiDist.textContent = `${Math.round(dist)}m`;
  }

  setPrompt(text: string | null, progress01: number): void {
    if (text) {
      this.prompt.classList.add('show');
      this.promptText.textContent = text;
      const deg = Math.round(progress01 * 360);
      this.promptRing.style.background = `conic-gradient(var(--cyan) ${deg}deg, rgba(90,120,160,0.15) ${deg}deg)`;
    } else {
      this.prompt.classList.remove('show');
    }
  }

  toast(msg: string, purple = false): void {
    this.toastEl.textContent = msg;
    this.toastEl.classList.toggle('purple', purple);
    this.toastEl.classList.add('show');
    this.toastTimer = 2.2;
  }

  setPerf(s: PerfSample): void {
    this.perfLine.textContent = `${s.fps.toFixed(0)} FPS · ${s.frameMs.toFixed(1)}ms · ${s.drawCalls} calls · ${(s.triangles / 1000).toFixed(0)}k tri · ${TIER_LABEL[s.tier]}`;
  }

  setGallopVignette(on: boolean): void {
    this.vignette.style.opacity = on ? '1' : '0';
  }

  update(dt: number): void {
    if (this.toastTimer > 0) {
      this.toastTimer -= dt;
      if (this.toastTimer <= 0) this.toastEl.classList.remove('show');
    }
  }
}
