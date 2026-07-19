import * as THREE from 'three';
import { CAMERA } from '../config/balance';
import type { Terrain } from '../world/Terrain';
import type { KnightController } from './KnightController';

/* ===================== 动感调参（全部集中在此，幅度克制） ===================== */
const SHAKE = {
  // 落地震屏：振幅随下落速度缩放（轻落微震、高落明显）
  landTraumaGain: 0.085,     // 每 m/s 下落速度转化的 trauma 量
  landTraumaMax: 0.85,       // 单次落地 trauma 上限（防过震）
  landMinFall: 1.2,          // 低于该下落速度不震（m/s，原地小颠簸忽略）
  // 碰撞震屏：短促震动 + 轻微击退
  collideTrauma: 0.5,        // 碰撞 trauma 脉冲（全速）
  collideKick: 0.24,         // 碰撞击退位移 m（全速）
  kickDecay: 7.5,            // 击退指数衰减速率 /s
  // trauma 包络：振幅 = trauma²，满幅约 0.38s 收敛（0.3~0.5s 区间）
  traumaDecay: 2.6,
  shakeAmp: 0.3,             // trauma 抖动的位置幅度 m（trauma=1 时）
  shakeFreqX: 27.0,          // 抖动拟噪声频率（双正弦叠加）
  shakeFreqY: 31.0,
  // 奔驰低频颠簸：与马背起伏同频（步频按 speed01 近似混合）
  bobAmp: 0.05,              // 垂直颠簸幅度 m（全速）
  bobSideAmp: 0.028,         // 横向微摆幅度 m（全速）
  bobIn: 0.4, bobFull: 0.85, // 颠簸随 speed01 渐入带（低速/静止完全不动）
  // 急转横向微摆
  turnSway: 0.07,            // 满打满转时的横摆 m
  turnSwayRate: 6.0          // 横摆平滑速率 /s
} as const;

/**
 * 步频近似（Hz）：与 KnightRig 步态权重同形的 walk/trot/gallop 混合曲线，
 * 数值抄自 GAIT.freqWalk/freqTrot/freqGallop（只读对齐，避免跨文件依赖私有常量）。
 */
function gaitFreq(speed01: number): number {
  const mTrot = THREE.MathUtils.smoothstep(speed01, 0.16, 0.34);
  const mGallop = THREE.MathUtils.smoothstep(speed01, 0.56, 0.84);
  return (1 - mTrot) * 1.5 + mTrot * (1 - mGallop) * 2.15 + mGallop * 2.45;
}

/**
 * 第三人称跟随相机 —— 弹性跟随 + 奔驰 FOV 冲击 + 地形防穿 + 动感叠加。
 * 对应移植工程中的 Cinemachine Follow/LookAt + Impulse 组合。
 *
 * 动感（落地/碰撞/奔驰/急转）全部叠加在最终相机位置上（局部右/上轴 + 世界水平击退），
 * 不改 lookAt 朝向逻辑；trauma 归零、低速/静止时相机完全静止。
 */
export class FollowCamera {
  private camPos = new THREE.Vector3();
  private lookAt = new THREE.Vector3();
  private initialized = false;

  // ---- 动感状态 ----
  private trauma = 0;            // 冲击震屏强度 0..1（振幅 = trauma²）
  private shakeT = 0;            // 拟噪声采样时钟
  private bobPhase = 0;          // 奔驰颠簸相位（弧度）
  private sway = 0;              // 急转横摆平滑值 m
  private kick = new THREE.Vector3(); // 碰撞击退位移（世界水平，指数衰减）
  private tmpRight = new THREE.Vector3();
  private tmpUp = new THREE.Vector3();

  constructor(private camera: THREE.PerspectiveCamera, private terrain: Terrain) {}

  /** 落地震屏：fallSpeed 为落地瞬间下落速度 m/s（由 Game 在 consumeLanded 时传入）。 */
  onLanded(fallSpeed: number): void {
    if (fallSpeed < SHAKE.landMinFall) return;
    this.trauma = Math.min(1, this.trauma + Math.min(SHAKE.landTraumaMax, fallSpeed * SHAKE.landTraumaGain));
  }

  /** 碰撞震屏：dirX/dirZ 为运动方向（击退取其反向），strength01 为碰撞强度 0..1。 */
  onCollide(dirX: number, dirZ: number, strength01 = 1): void {
    const s = THREE.MathUtils.clamp(strength01, 0, 1);
    this.trauma = Math.min(1, this.trauma + SHAKE.collideTrauma * s);
    const len = Math.hypot(dirX, dirZ) || 1;
    this.kick.x -= (dirX / len) * SHAKE.collideKick * s;
    this.kick.z -= (dirZ / len) * SHAKE.collideKick * s;
  }

  update(dt: number, knight: KnightController): void {
    const back = CAMERA.distance + knight.speed01 * (CAMERA.gallopDistance - CAMERA.distance);
    const dirX = Math.sin(knight.heading);
    const dirZ = Math.cos(knight.heading);

    const desired = new THREE.Vector3(
      knight.position.x - dirX * back,
      knight.position.y + CAMERA.height + knight.speed01 * 0.5,
      knight.position.z - dirZ * back
    );
    // 相机不入地
    const minY = this.terrain.getHeight(desired.x, desired.z) + 1.1;
    desired.y = Math.max(desired.y, minY);

    const lookTarget = new THREE.Vector3(
      knight.position.x + dirX * CAMERA.lookAhead,
      knight.position.y + CAMERA.lookUp,
      knight.position.z + dirZ * CAMERA.lookAhead
    );

    if (!this.initialized) {
      this.camPos.copy(desired);
      this.lookAt.copy(lookTarget);
      this.initialized = true;
    } else {
      const k = 1 - Math.exp(-CAMERA.damping * dt);
      this.camPos.lerp(desired, k);
      this.lookAt.lerp(lookTarget, Math.min(1, k * 1.6));
    }

    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.lookAt);

    // 奔驰视野冲击
    const targetFov = CAMERA.fov + knight.speed01 * (CAMERA.gallopFov - CAMERA.fov);
    this.camera.fov += (targetFov - this.camera.fov) * Math.min(1, dt * 4);
    this.camera.updateProjectionMatrix();

    this.applyMotion(dt, knight);
  }

  /**
   * 动感叠加：trauma 冲击抖动（落地/碰撞）+ 奔驰低频颠簸 + 急转横摆 + 碰撞击退。
   * 只平移最终相机位置（lookAt 之后），不参与朝向；所有分量归零时不触碰相机。
   */
  private applyMotion(dt: number, knight: KnightController): void {
    const speed01 = knight.speed01;

    // 奔驰颠簸相位：速度带入带，步频与马背起伏同频（垂直每步态周期两次）
    const bobW = THREE.MathUtils.smoothstep(speed01, SHAKE.bobIn, SHAKE.bobFull);
    if (bobW > 0) this.bobPhase += dt * gaitFreq(speed01) * Math.PI * 2;

    // 急转横摆（平滑趋近，回正自动归零）
    this.sway += ((-knight.turnVisual * SHAKE.turnSway * speed01) - this.sway) * Math.min(1, dt * SHAKE.turnSwayRate);

    // trauma 包络与拟噪声时钟
    this.shakeT += dt;
    this.trauma = Math.max(0, this.trauma - dt * SHAKE.traumaDecay);
    const amp = this.trauma * this.trauma * SHAKE.shakeAmp;

    // 碰撞击退指数衰减
    this.kick.multiplyScalar(Math.exp(-SHAKE.kickDecay * dt));

    const active = amp > 1e-4 || bobW > 0 || Math.abs(this.sway) > 1e-4 || this.kick.lengthSq() > 1e-6;
    if (!active) return;

    // 局部轴（右/上）来自 lookAt 之后的相机矩阵：抖动绕视线分布，不干扰朝向
    this.tmpRight.setFromMatrixColumn(this.camera.matrix, 0);
    this.tmpUp.setFromMatrixColumn(this.camera.matrix, 1);

    const t = this.shakeT;
    const nx = Math.sin(t * SHAKE.shakeFreqX) * 0.6 + Math.sin(t * SHAKE.shakeFreqX * 1.83 + 1.3) * 0.4;
    const ny = Math.sin(t * SHAKE.shakeFreqY + 0.7) * 0.6 + Math.sin(t * SHAKE.shakeFreqY * 1.71 + 2.1) * 0.4;

    const lateral = nx * amp + Math.sin(this.bobPhase) * SHAKE.bobSideAmp * bobW + this.sway;
    const vertical = ny * amp * 0.8 + Math.sin(this.bobPhase * 2) * SHAKE.bobAmp * bobW;

    this.camera.position
      .addScaledVector(this.tmpRight, lateral)
      .addScaledVector(this.tmpUp, vertical)
      .add(this.kick);
  }
}
