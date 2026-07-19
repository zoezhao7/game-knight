import * as THREE from 'three';

/**
 * 林间光柱（god rays）—— 古树暖金 / 祭坛青蓝的伪体积光束。
 *
 * 技术路线（沿用项目「光束渐变 alphaMap 圆柱」并升级）：
 *  1. 每束 = 1 个上大下小的开口锥筒 + 2 片交叉旋转薄片，全部加性混合、
 *     depthWrite:false、fog:false，远看是锥、近看穿片，叠出体积感；
 *  2. alphaMap 为程序生成的竖直渐变（顶部亮 → 底部透明），薄片额外乘水平
 *     边缘衰减（alphaMap 取绿色通道，故把衰减烘进灰度而非 alpha 通道）；
 *  3. 每束独立材质（仅 12 个静态材质，启动时一次编译），呼吸脉动直接改
 *     opacity（0.7~1.0 包络，频率/相位逐束错开），不做逐帧材质编译；
 *  4. 状态钩子走 Game 层事件转发：祭坛未激活常亮但弱（dimOpacity）、
 *     点亮后淡入增强（litOpacity）；古树光束恒亮（阳光穿冠），重燃后
 *     igniteBoost 微幅提亮庆祝。
 */

/** 古树光束调参（本模块自有常量，不入 balance.ts） */
const TREE_SHAFT = {
  color: 0xffd08c,        // 暖金：阳光穿林（偏饱和，补偿加性+ACES 的洗白）
  baseOpacity: 0.115,
  igniteBoost: 0.07,      // 重燃后额外提亮
  breathFreq: 0.45,       // 呼吸基频（rad/s），逐束 +0.09 错开
  breathAmp: 0.3,         // 0.7~1.0 包络
  tiltX: 0.06,            // 沿日光方向微倾（太阳方位 60,95,35）
  tiltZ: -0.11,
  // 相对古树中心的水平偏移 / 顶半径 / 底半径 / 高度
  defs: [
    { ox: -3.4, oz: 1.6, rTop: 2.6, rBottom: 1.0, h: 19 },
    { ox: 2.9, oz: -1.8, rTop: 2.0, rBottom: 0.8, h: 16 },
    { ox: 1.1, oz: 3.6, rTop: 1.6, rBottom: 0.65, h: 15 }
  ]
} as const;

/** 祭坛光束调参 */
const SHRINE_SHAFT = {
  color: 0x86e9ff,        // 青蓝：与悬浮水晶呼应
  dimOpacity: 0.07,       // 未激活：常亮但弱
  litOpacity: 0.24,       // 激活后增强
  litFade: 1.6,           // 激活增强淡入速率（1/s，指数趋近）
  breathFreq: 0.6,
  breathAmp: 0.3,
  rTop: 1.9,
  rBottom: 0.65,
  h: 17,
  tiltX: 0.05,
  tiltZ: -0.09
} as const;

const SLICE_COUNT = 2;            // 每束旋转薄片数
const SLICE_SPIN = [0.1, -0.065]; // 薄片角速度（rad/s，异向）

/** Game 层每帧转发的任务状态。 */
export interface LightShaftState {
  shrineLit: boolean[];
  treeIgnited: boolean;
}

interface Shaft {
  mats: THREE.MeshBasicMaterial[]; // [锥筒材质, 薄片材质]
  phase: number;
  freq: number;
}

/** 锥筒竖直渐变：顶部亮 → 底部透明（green 通道承载，v=1 对应贴图顶行）。 */
function makeConeGradientTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 16; c.height = 128;
  const ctx = c.getContext('2d')!;
  const g = ctx.createLinearGradient(0, 0, 0, 128);
  g.addColorStop(0, 'rgba(255,255,255,0.95)');
  g.addColorStop(0.45, 'rgba(255,255,255,0.38)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 16, 128);
  return new THREE.CanvasTexture(c);
}

/** 薄片渐变：竖直（顶亮底透明）× 水平（边缘羽化），烘进灰度供 alphaMap 采样。 */
function makeSliceGradientTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 128;
  const ctx = c.getContext('2d')!;
  const v = ctx.createLinearGradient(0, 0, 0, 128);
  v.addColorStop(0, 'rgb(255,255,255)');
  v.addColorStop(0.45, 'rgb(110,110,110)');
  v.addColorStop(1, 'rgb(0,0,0)');
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, 64, 128);
  const h = ctx.createLinearGradient(0, 0, 64, 0);
  h.addColorStop(0, 'rgb(0,0,0)');
  h.addColorStop(0.5, 'rgb(255,255,255)');
  h.addColorStop(1, 'rgb(0,0,0)');
  ctx.globalCompositeOperation = 'multiply';
  ctx.fillStyle = h;
  ctx.fillRect(0, 0, 64, 128);
  return new THREE.CanvasTexture(c);
}

function makeShaftMaterial(color: number, alphaMap: THREE.Texture): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color,
    alphaMap,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
    side: THREE.DoubleSide
  });
}

export class LightShafts {
  readonly group = new THREE.Group();
  private treeShafts: Shaft[] = [];
  private shrineShafts: Shaft[] = [];
  private rotors: Array<{ obj: THREE.Object3D; speed: number }> = [];
  private shrineLitBlend: number[] = [];
  private treeIgniteBlend = 0;

  constructor(
    getHeight: (x: number, z: number) => number,
    shrinePositions: THREE.Vector3[],
    treePosition: THREE.Vector3
  ) {
    this.group.name = 'light-shafts';
    const coneTex = makeConeGradientTexture();
    const sliceTex = makeSliceGradientTexture();

    // ---- 古树：3 束暖金（顶半径大、底半径小的日光锥） ----
    TREE_SHAFT.defs.forEach((d, i) => {
      const shaft = this.buildShaft(
        treePosition.x + d.ox, treePosition.y, treePosition.z + d.oz,
        d.rTop, d.rBottom, d.h, TREE_SHAFT.color,
        TREE_SHAFT.tiltX, 0, TREE_SHAFT.tiltZ, coneTex, sliceTex // tiltY 恒 0：日光平行，各束倾斜方向一致
      );
      shaft.phase = i * 2.1;
      shaft.freq = TREE_SHAFT.breathFreq + i * 0.09;
      this.treeShafts.push(shaft);
    });

    // ---- 祭坛：每座 1 束青蓝 ----
    shrinePositions.forEach((p, i) => {
      const shaft = this.buildShaft(
        p.x, getHeight(p.x, p.z), p.z,
        SHRINE_SHAFT.rTop, SHRINE_SHAFT.rBottom, SHRINE_SHAFT.h, SHRINE_SHAFT.color,
        SHRINE_SHAFT.tiltX, 0, SHRINE_SHAFT.tiltZ, coneTex, sliceTex
      );
      shaft.phase = 1.3 + i * 2.6;
      shaft.freq = SHRINE_SHAFT.breathFreq + i * 0.08;
      this.shrineShafts.push(shaft);
      this.shrineLitBlend.push(0);
    });
  }

  /** 单束：定位 group → 微倾 group → 锥筒 + 交叉薄片。 */
  private buildShaft(
    x: number, y: number, z: number,
    rTop: number, rBottom: number, h: number, color: number,
    tiltX: number, tiltY: number, tiltZ: number,
    coneTex: THREE.Texture, sliceTex: THREE.Texture
  ): Shaft {
    const site = new THREE.Group();
    site.position.set(x, y, z);
    const tilt = new THREE.Group();
    tilt.rotation.set(tiltX, tiltY, tiltZ);
    site.add(tilt);

    const coneMat = makeShaftMaterial(color, coneTex);
    const cone = new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBottom, h, 10, 1, true), coneMat);
    cone.position.y = h / 2 + 0.1;
    tilt.add(cone);

    const sliceMat = makeShaftMaterial(color, sliceTex);
    const sliceGeo = new THREE.PlaneGeometry(rTop * 1.7, h);
    for (let s = 0; s < SLICE_COUNT; s++) {
      const slice = new THREE.Mesh(sliceGeo, sliceMat);
      slice.position.y = h / 2 + 0.1;
      slice.rotation.y = (s / SLICE_COUNT) * Math.PI;
      tilt.add(slice);
      this.rotors.push({ obj: slice, speed: SLICE_SPIN[s % SLICE_SPIN.length] });
    }

    this.group.add(site);
    return { mats: [coneMat, sliceMat], phase: 0, freq: 0.5 };
  }

  update(dt: number, t: number, state: LightShaftState): void {
    // 薄片缓慢旋转，叠加体积感
    for (const r of this.rotors) r.obj.rotation.y += dt * r.speed;

    // 古树：恒亮暖金呼吸；重燃后 igniteBlend 淡入微幅提亮
    const igniteTarget = state.treeIgnited ? 1 : 0;
    this.treeIgniteBlend += (igniteTarget - this.treeIgniteBlend) * Math.min(1, dt * 1.2);
    // 逐束呼吸：0.7~1.0 包络，相位错开
    for (const s of this.treeShafts) {
      const env = 0.7 + 0.3 * (0.5 + 0.5 * Math.sin(t * s.freq + s.phase));
      const opacity = (TREE_SHAFT.baseOpacity + TREE_SHAFT.igniteBoost * this.treeIgniteBlend) * env;
      s.mats[0].opacity = opacity;
      s.mats[1].opacity = opacity * 0.85; // 薄片略弱，避免叠加过曝
    }

    // 祭坛：未激活常亮但弱 → 激活淡入增强；同包络呼吸
    for (let i = 0; i < this.shrineShafts.length; i++) {
      const s = this.shrineShafts[i];
      const lit = state.shrineLit[i] ? 1 : 0;
      this.shrineLitBlend[i] += (lit - this.shrineLitBlend[i]) * Math.min(1, dt * SHRINE_SHAFT.litFade);
      const env = 0.7 + 0.3 * (0.5 + 0.5 * Math.sin(t * s.freq + s.phase));
      const base = SHRINE_SHAFT.dimOpacity + (SHRINE_SHAFT.litOpacity - SHRINE_SHAFT.dimOpacity) * this.shrineLitBlend[i];
      const opacity = base * env;
      s.mats[0].opacity = opacity;
      s.mats[1].opacity = opacity * 0.85;
    }
  }
}
