import { PERF, type QualityTier } from '../config/balance';

/**
 * 性能分级与指标采集。
 * - 三档画质：分辨率倍率 / 阴影贴图 / 粒子与草丛数量（草丛重建由 Forest 监听）。
 * - PerfMonitor：EMA 帧率、帧耗时、drawcall / 三角形数（renderer.info）。
 * - 自动降档：连续低于阈值触发，对应移植工程中的 QualitySettings 自适应逻辑。
 */
export interface PerfSample {
  fps: number;
  frameMs: number;
  drawCalls: number;
  triangles: number;
  tier: QualityTier;
}

export class Quality {
  tier: QualityTier;
  onTierChange: ((tier: QualityTier) => void) | null = null;

  private belowAccum = 0;
  private msEma = 16;

  constructor() {
    const cores = navigator.hardwareConcurrency ?? 4;
    const dpr = window.devicePixelRatio || 1;
    this.tier = cores >= 6 && dpr <= 2 ? 'high' : 'medium';
  }

  get settings() {
    return PERF.tiers[this.tier];
  }

  setTier(t: QualityTier): void {
    if (t === this.tier) return;
    this.tier = t;
    this.belowAccum = 0;
    this.onTierChange?.(t);
  }

  cycleTier(): QualityTier {
    const order: QualityTier[] = ['high', 'medium', 'low'];
    const next = order[(order.indexOf(this.tier) + 1) % order.length];
    this.setTier(next);
    return next;
  }

  /** 每帧采样；返回当前 EMA 指标。FPS 由帧耗时均值推导，避免瞬时倒数失真。 */
  sample(dtMs: number, info: { render: { calls: number; triangles: number } }): PerfSample {
    this.msEma += (dtMs - this.msEma) * 0.05;
    const fps = 1000 / Math.max(this.msEma, 0.01);

    if (fps < PERF.autoDegradeBelow && this.tier !== 'low') {
      this.belowAccum += dtMs / 1000;
      if (this.belowAccum >= PERF.degradeWindowSec) {
        this.setTier(this.tier === 'high' ? 'medium' : 'low');
      }
    } else {
      this.belowAccum = Math.max(0, this.belowAccum - dtMs / 500);
    }

    return {
      fps,
      frameMs: this.msEma,
      drawCalls: info.render.calls,
      triangles: info.render.triangles,
      tier: this.tier
    };
  }
}
