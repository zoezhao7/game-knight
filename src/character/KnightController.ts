import * as THREE from 'three';
import { KNIGHT, WORLD } from '../config/balance';
import type { ControlSource } from '../core/AutoPilot';
import type { Terrain } from '../world/Terrain';
import type { Collider } from '../world/Forest';

/**
 * 骑乘控制器 —— 速度/转向/冲刺耐力/跳跃/碰撞，输出战马世界位姿。
 * 对应移植工程中的 CharacterController（Unity CC → 自研运动学控制器）。
 */
export class KnightController {
  readonly position = new THREE.Vector3();
  heading = Math.PI;           // 面朝 -Z（出生点望向森林中心）
  speed = 0;
  stamina: number = KNIGHT.staminaMax;
  exhausted = false;
  grounded = true;
  private vertVel = 0;
  private jumpOffset = 0;
  turnVisual = 0;
  speed01 = 0;
  private justJumped = false;
  private justLanded = false;

  constructor(private terrain: Terrain, private colliders: Collider[]) {
    this.position.set(WORLD.spawnPoint.x, 0, WORLD.spawnPoint.z);
    this.position.y = terrain.getHeight(this.position.x, this.position.z);
  }

  update(dt: number, input: ControlSource): void {
    this.justJumped = false;
    this.justLanded = false;

    // ---- 转向（高速转向能力下降，更真实的骑乘手感） ----
    const turnRate = THREE.MathUtils.lerp(KNIGHT.turnRate, KNIGHT.turnRateAtSpeed, this.speed01);
    const turn = input.turnAxis;
    if (this.speed > 0.4 || input.moveAxis !== 0) {
      this.heading -= turn * turnRate * dt * (input.moveAxis < 0 ? -1 : 1);
    }
    this.turnVisual += (turn - this.turnVisual) * Math.min(1, dt * 7);

    // ---- 冲刺与耐力 ----
    const wantGallop = input.galloping && input.moveAxis > 0 && !this.exhausted;
    if (wantGallop && this.speed > KNIGHT.walkSpeed * 0.7) {
      this.stamina -= KNIGHT.staminaDrain * dt;
      if (this.stamina <= KNIGHT.exhaustedAt) {
        this.stamina = 0;
        this.exhausted = true;
      }
    } else {
      this.stamina = Math.min(KNIGHT.staminaMax, this.stamina + KNIGHT.staminaRegen * dt);
      if (this.exhausted && this.stamina > KNIGHT.staminaMax * (KNIGHT.staminaRecoverAt ?? 0.35)) this.exhausted = false;
    }

    // ---- 加减速 ----
    const maxSpeed = wantGallop ? KNIGHT.gallopSpeed : KNIGHT.walkSpeed;
    let target = 0;
    if (input.moveAxis > 0) target = maxSpeed;
    else if (input.moveAxis < 0) target = -KNIGHT.walkSpeed * 0.45;
    const accel = Math.abs(target) > Math.abs(this.speed) ? KNIGHT.accel : KNIGHT.brakeAccel;
    this.speed = THREE.MathUtils.damp(this.speed, target, accel / Math.max(maxSpeed, 1), dt);
    if (Math.abs(this.speed) < 0.02 && target === 0) this.speed = 0;
    this.speed01 = Math.min(1, Math.abs(this.speed) / KNIGHT.gallopSpeed);

    // ---- 位移 ----
    const dirX = Math.sin(this.heading);
    const dirZ = Math.cos(this.heading);
    this.position.x += dirX * this.speed * dt;
    this.position.z += dirZ * this.speed * dt;

    // ---- 碰撞（圆形推挤） ----
    for (const c of this.colliders) {
      const dx = this.position.x - c.x;
      const dz = this.position.z - c.z;
      const rr = c.r + KNIGHT.collideRadius;
      const d2 = dx * dx + dz * dz;
      if (d2 < rr * rr && d2 > 1e-6) {
        const d = Math.sqrt(d2);
        const push = (rr - d) / d;
        this.position.x += dx * push;
        this.position.z += dz * push;
        this.speed *= 0.86;
      }
    }
    // 世界边界
    const r = Math.hypot(this.position.x, this.position.z);
    const maxR = WORLD.playableRadius - 2;
    if (r > maxR) {
      this.position.x *= maxR / r;
      this.position.z *= maxR / r;
    }

    // ---- 跳跃 / 落地 ----
    if (this.grounded && input.consumePressed('Space')) {
      this.vertVel = KNIGHT.jumpVelocity * (0.7 + this.speed01 * 0.5);
      this.grounded = false;
      this.justJumped = true;
    }
    const groundY = this.terrain.getHeight(this.position.x, this.position.z);
    if (!this.grounded) {
      this.vertVel -= KNIGHT.gravity * dt;
      this.jumpOffset += this.vertVel * dt;
      if (this.jumpOffset <= 0) {
        this.jumpOffset = 0;
        this.grounded = true;
        this.justLanded = true;
      }
    }
    this.position.y = groundY + this.jumpOffset;
  }

  get isGalloping(): boolean {
    return this.speed > KNIGHT.walkSpeed + 1;
  }

  get vertVelocity(): number {
    return this.grounded ? 0 : this.vertVel;
  }

  consumeJumped(): boolean { const j = this.justJumped; this.justJumped = false; return j; }
  consumeLanded(): boolean { const l = this.justLanded; this.justLanded = false; return l; }

  /** 同步到渲染对象（含坡度贴合）。 */
  applyTo(obj: THREE.Object3D): void {
    obj.position.copy(this.position);
    obj.rotation.set(0, this.heading, 0);
    if (this.grounded) {
      const ahead = this.terrain.getHeight(
        this.position.x + Math.sin(this.heading) * 1.4,
        this.position.z + Math.cos(this.heading) * 1.4
      );
      const behind = this.terrain.getHeight(
        this.position.x - Math.sin(this.heading) * 1.4,
        this.position.z - Math.cos(this.heading) * 1.4
      );
      obj.rotation.x = THREE.MathUtils.clamp(Math.atan2(behind - ahead, 2.8), -0.3, 0.3) * (0.4 + this.speed01 * 0.6);
    }
  }
}
