import * as THREE from 'three';
import { WORLD } from '../config/balance';
import { makeSoftDotTexture } from '../materials/MaterialLibrary';
import { mulberry32 } from '../core/noise';
import type { Terrain } from './Terrain';

/**
 * 粒子系统 —— 白昼花粉光尘（常驻）+ 对象池式爆发粒子（拾取/净化/蹄尘）。
 * 对应移植工程中的 ParticleSystem 预制体，此处用 Points 统一模拟，drawcall 恒定。
 *
 * 爆发粒子增强（画面优化期）：
 *  - 逐粒子尺寸（aSize attribute 经 onBeforeCompile 注入），支持"先胀后缩"生命周期曲线
 *  - 逐粒子重力 / 阻尼 / 透明度缓出指数，burst() 通过可选 BurstOptions 控制（缺省保持旧观感）
 *  - 蹄尘专项：落地尘土量随骑士速度缩放、急转侧向甩尘、锥形初速、奔驰持续小扬尘
 *  - 池满时复用剩余寿命最短（最旧）的粒子，上限 MAX_BURST 不变
 * 骑士位置经 window.__AZURE__?.knightPos 防御性读取（跨代理契约，未就绪时按中速降级，不报错）
 */

/** 爆发粒子可选行为参数（全部可选；缺省保持既有视觉） */
export interface BurstOptions {
  size?: number;      // 基础尺寸倍率（默认 1）
  gravity?: number;   // 重力加速度（默认 3.2）
  drag?: number;      // 空气阻尼系数（默认 1.4）
  spread?: number;    // 水平锥形扩散系数（默认 0.6）
  grow?: number;      // 先胀后缩：膨胀期占生命周期比例 0~0.9（默认 0 关闭，尺寸恒定）
  growAmp?: number;   // 膨胀峰值幅度（默认 0.8）
  fadePow?: number;   // 透明度缓出指数（默认 1 线性；>1 前段持亮、尾段快衰）
  bright?: number;    // 颜色亮度倍率（默认 1；拾取光爆加亮用）
}

/** 蹄尘调参（本模块自有常量，不入 balance.ts） */
const DUST = {
  color: 0xcbb98a,       // Game.ts 蹄尘/落地尘唯一用色，据此识别尘类爆发
  size: 1.5,             // 尘粒基础尺寸倍率
  gravity: 6.2,          // 更接近真实尘土的快速沉降
  drag: 2.7,             // 尘土空气阻尼（横向快速衰减）
  spread: 1.05,          // 锥形水平扩散
  grow: 0.26,            // 生命周期前 26% 膨胀
  growAmp: 0.9,          // 膨胀峰值 +90%
  fadePow: 1.7,          // 透明度缓出
  speedRef: 15.5,        // 对应 KNIGHT.gallopSpeed（本地副本，避免反向依赖）
  countSpeedScale: 1.15, // 尘土量随速度缩放幅度（全速 +115%）
  lateralRef: 6.0,       // 侧向加速度参考值（达到即视为急转）
  lateralKick: 2.6,      // 急转甩尘最大侧向初速
  trailMinSpeed: 0.45,   // 持续小扬尘的速度门槛（占 speedRef 比例）
  trailLifeMul: 1.35     // 奔驰时尘粒寿命延长（余烟滞留）
} as const;

interface BurstParticle {
  alive: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  life: number;
  maxLife: number;
  size: number;
  gravity: number;
  drag: number;
  grow: number;
  growAmp: number;
  fadePow: number;
  color: THREE.Color;
}

export class Particles {
  readonly group = new THREE.Group();
  private pollen: THREE.Points;
  private pollenData!: Float32Array;
  private pollenCount = 0;

  private burstPool: BurstParticle[] = [];
  private burstPoints: THREE.Points;
  private burstGeo: THREE.BufferGeometry;
  private static MAX_BURST = 320;

  // 骑士运动遥测（供蹄尘缩放/甩尘；读取不到契约句柄时保持默认中速，静默降级）
  private prevKnightPos = new THREE.Vector3();
  private prevKnightVel = new THREE.Vector3();
  private knightSpeed = 0;
  private knightLateral = 0;
  private knightSeen = false;

  constructor(terrain: Terrain, pollenCount: number) {
    this.group.name = 'particles';
    const tex = makeSoftDotTexture();

    // ---- 常驻花粉光尘 ----
    this.pollenGeoInit(pollenCount, terrain);
    this.pollen = new THREE.Points(
      this.pollenGeoRef!,
      new THREE.PointsMaterial({
        map: tex, size: 0.55, transparent: true, opacity: 0.75,
        color: 0xfff3c0, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true
      })
    );
    this.pollen.frustumCulled = false;
    this.group.add(this.pollen);

    // ---- 爆发粒子池 ----
    this.burstGeo = new THREE.BufferGeometry();
    this.burstGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(Particles.MAX_BURST * 3), 3));
    this.burstGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(Particles.MAX_BURST * 3), 3));
    // 逐粒子尺寸：onBeforeCompile 注入 attribute，渲染器自动维护 sizeAttenuation 的 scale uniform
    this.burstGeo.setAttribute('aSize', new THREE.BufferAttribute(new Float32Array(Particles.MAX_BURST), 1));
    for (let i = 0; i < Particles.MAX_BURST; i++) {
      this.burstPool.push({
        alive: false, pos: new THREE.Vector3(), vel: new THREE.Vector3(),
        life: 0, maxLife: 1, size: 1,
        gravity: 3.2, drag: 1.4, grow: 0, growAmp: 0.8, fadePow: 1,
        color: new THREE.Color()
      });
    }
    const burstMat = new THREE.PointsMaterial({
      map: tex, size: 0.5, transparent: true, vertexColors: true,
      depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true
    });
    burstMat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aSize;')
        .replace('gl_PointSize = size;', 'gl_PointSize = size * aSize;');
    };
    this.burstPoints = new THREE.Points(this.burstGeo, burstMat);
    this.burstPoints.frustumCulled = false;
    this.group.add(this.burstPoints);
  }

  private pollenGeoRef: THREE.BufferGeometry | null = null;

  private pollenGeoInit(count: number, terrain: Terrain): void {
    this.pollenCount = count;
    const rng = mulberry32(31337);
    this.pollenData = new Float32Array(count * 4); // x,y,z,phase
    const pos = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const a = rng() * Math.PI * 2;
      const r = Math.sqrt(rng()) * (WORLD.playableRadius - 10);
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      const y = terrain.getHeight(x, z) + 0.6 + rng() * 5;
      this.pollenData[i * 4] = x;
      this.pollenData[i * 4 + 1] = y;
      this.pollenData[i * 4 + 2] = z;
      this.pollenData[i * 4 + 3] = rng() * Math.PI * 2;
      pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z;
    }
    this.pollenGeoRef = new THREE.BufferGeometry();
    this.pollenGeoRef.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  }

  /** 画质档位切换时重建花粉（数量变化）。 */
  rebuildPollen(count: number, terrain: Terrain): void {
    this.pollenGeoInit(count, terrain);
    this.pollen.geometry.dispose();
    this.pollen.geometry = this.pollenGeoRef!;
  }

  /** 防御性读取骑士世界坐标活引用（跨代理契约 __AZURE__.knightPos；未就绪返回 null）。 */
  private readKnightPos(): THREE.Vector3 | null {
    try {
      const h = (window as unknown as {
        __AZURE__?: { knightPos?: unknown; knight?: { position?: unknown } }
      }).__AZURE__;
      const p = h?.knightPos;
      if (p && (p as THREE.Vector3).isVector3) return p as THREE.Vector3;
      const kp = h?.knight?.position; // 契约未就绪时的既有句柄兜底
      if (kp && (kp as THREE.Vector3).isVector3) return kp as THREE.Vector3;
    } catch { /* 静默降级 */ }
    return null;
  }

  /** 骑士速度/侧向加速度遥测（平滑值，供蹄尘参数缩放）。 */
  private trackKnight(dt: number): void {
    const kp = this.readKnightPos();
    if (!kp || dt <= 0) return;
    if (!this.knightSeen) {
      this.prevKnightPos.copy(kp);
      this.prevKnightVel.set(0, 0, 0);
      this.knightSeen = true;
      return;
    }
    const inv = 1 / dt;
    const vx = (kp.x - this.prevKnightPos.x) * inv;
    const vz = (kp.z - this.prevKnightPos.z) * inv;
    const speed = Math.hypot(vx, vz);
    this.knightSpeed += (speed - this.knightSpeed) * Math.min(1, dt * 8);
    // 侧向加速度：加速度在行进方向垂直轴上的投影（急转甩尘依据）
    let lateral = 0;
    if (speed > 0.5) {
      const dirX = vx / speed;
      const dirZ = vz / speed;
      const ax = (vx - this.prevKnightVel.x) * inv;
      const az = (vz - this.prevKnightVel.z) * inv;
      lateral = Math.abs(ax * -dirZ + az * dirX);
    }
    this.knightLateral += (lateral - this.knightLateral) * Math.min(1, dt * 5);
    this.prevKnightVel.set(vx, 0, vz);
    this.prevKnightPos.copy(kp);
  }

  /** 取粒子：优先空闲粒子；池满时复用剩余寿命最短（最旧）者，上限不变。 */
  private allocParticle(): BurstParticle {
    let oldest = this.burstPool[0];
    for (const p of this.burstPool) {
      if (!p.alive) return p;
      if (p.life < oldest.life) oldest = p;
    }
    return oldest;
  }

  /** 触发一阵爆发粒子。opts 缺省时保持既有视觉；蹄尘色自动套用尘土行为。 */
  burst(origin: THREE.Vector3, color: number, count: number, speed = 4, life = 0.8, upBias = 1.6, opts?: BurstOptions): void {
    const isDust = color === DUST.color;
    let n = count;
    let kickX = 0;
    let kickZ = 0;
    let linger = false;
    if (isDust) {
      // 落地尘土量随速度缩放（读不到骑士遥测时按中速 0.4 处理）
      const speedRatio = this.knightSeen
        ? THREE.MathUtils.clamp(this.knightSpeed / DUST.speedRef, 0, 1)
        : 0.4;
      linger = speedRatio > DUST.trailMinSpeed; // 奔驰持续小扬尘：加量 + 延寿
      n = Math.round(count * (0.7 + speedRatio * DUST.countSpeedScale) + (linger ? 2 : 0));
      // 急转侧向甩尘：沿行进方向的垂直轴甩出
      if (this.knightLateral > 1.2 && this.knightSpeed > 2) {
        const latRatio = Math.min(1, this.knightLateral / DUST.lateralRef);
        const dirX = this.prevKnightVel.x / this.knightSpeed;
        const dirZ = this.prevKnightVel.z / this.knightSpeed;
        kickX = -dirZ * latRatio * DUST.lateralKick;
        kickZ = dirX * latRatio * DUST.lateralKick;
      }
    }
    const size0 = opts?.size ?? (isDust ? DUST.size : 1);
    const gravity = opts?.gravity ?? (isDust ? DUST.gravity : 3.2);
    const drag = opts?.drag ?? (isDust ? DUST.drag : 1.4);
    const spread = opts?.spread ?? (isDust ? DUST.spread : 0.6);
    const grow = opts?.grow ?? (isDust ? DUST.grow : 0);
    const growAmp = opts?.growAmp ?? (isDust ? DUST.growAmp : 0.8);
    const fadePow = opts?.fadePow ?? (isDust ? DUST.fadePow : 1);
    const bright = opts?.bright ?? 1;
    const lifeMul = linger ? DUST.trailLifeMul : 1;

    const c = new THREE.Color(color);
    for (let i = 0; i < n; i++) {
      const p = this.allocParticle();
      p.alive = true;
      p.pos.copy(origin);
      const a = Math.random() * Math.PI * 2;
      const v = (0.4 + Math.random() * 0.6) * speed;
      // 锥形初速：水平扩散 + 上扬，叠加急转侧向甩尘
      p.vel.set(
        Math.cos(a) * v * spread + kickX * (0.5 + Math.random() * 0.5),
        Math.random() * upBias * speed * 0.5 + 0.5,
        Math.sin(a) * v * spread + kickZ * (0.5 + Math.random() * 0.5)
      );
      p.maxLife = life * (0.7 + Math.random() * 0.6) * lifeMul;
      p.life = p.maxLife;
      p.size = size0 * (0.7 + Math.random() * 0.6);
      p.gravity = gravity;
      p.drag = drag;
      p.grow = grow;
      p.growAmp = growAmp;
      p.fadePow = fadePow;
      p.color.copy(c).offsetHSL((Math.random() - 0.5) * 0.05, 0, (Math.random() - 0.5) * 0.2);
      if (bright !== 1) p.color.multiplyScalar(bright);
    }
  }

  update(dt: number, t: number): void {
    this.trackKnight(dt);
    // 花粉缓慢漂浮
    if (this.pollenGeoRef) {
      const pos = this.pollenGeoRef.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < this.pollenCount; i++) {
        const ph = this.pollenData[i * 4 + 3];
        pos.setX(i, this.pollenData[i * 4] + Math.sin(t * 0.35 + ph) * 1.6);
        pos.setY(i, this.pollenData[i * 4 + 1] + Math.sin(t * 0.5 + ph * 2.1) * 0.8);
        pos.setZ(i, this.pollenData[i * 4 + 2] + Math.cos(t * 0.28 + ph) * 1.6);
      }
      pos.needsUpdate = true;
    }
    // 爆发粒子
    const pos = this.burstGeo.attributes.position as THREE.BufferAttribute;
    const col = this.burstGeo.attributes.color as THREE.BufferAttribute;
    const siz = this.burstGeo.attributes.aSize as THREE.BufferAttribute;
    for (let i = 0; i < Particles.MAX_BURST; i++) {
      const p = this.burstPool[i];
      if (p.alive) {
        p.life -= dt;
        if (p.life <= 0) {
          p.alive = false;
        } else {
          p.vel.y -= dt * p.gravity;
          p.vel.multiplyScalar(Math.max(0, 1 - dt * p.drag));
          p.pos.addScaledVector(p.vel, dt);
        }
      }
      const k = p.alive ? Math.max(0, p.life / p.maxLife) : 0;
      // 尺寸曲线：grow>0 时先胀后缩（0.45 → 1+growAmp → 20%）；否则恒定
      let sizeK = 1;
      if (p.alive && p.grow > 0) {
        const age = 1 - k;
        if (age < p.grow) {
          sizeK = 0.45 + (age / p.grow) * (0.55 + p.growAmp);
        } else {
          sizeK = (1 + p.growAmp) * (1 - ((age - p.grow) / (1 - p.grow)) * 0.8);
        }
      }
      const fade = Math.pow(k, p.fadePow); // 透明度缓出
      pos.setXYZ(i, p.pos.x, p.alive ? p.pos.y : -999, p.pos.z);
      col.setXYZ(i, p.color.r * fade, p.color.g * fade, p.color.b * fade);
      siz.setX(i, p.alive ? p.size * sizeK : 0);
    }
    pos.needsUpdate = true;
    col.needsUpdate = true;
    siz.needsUpdate = true;
  }
}
