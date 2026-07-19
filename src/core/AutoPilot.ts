import { PATH_POINTS } from '../world/Terrain';
import type { KnightController } from '../character/KnightController';

/**
 * 控制源抽象 —— 玩家输入与自动巡游共用同一接口，供控制器消费。
 */
export interface ControlSource {
  readonly moveAxis: number;
  readonly turnAxis: number;
  readonly galloping: boolean;
  readonly interactHeld: boolean;
  consumePressed(...codes: string[]): boolean;
}

/**
 * 自动巡游 —— 演示/截图模式（URL 加 ?auto=1 生效）。
 * 沿林道航点自动驾驶，兼作无头环境下的可玩性冒烟测试。
 */
export class AutoPilot implements ControlSource {
  moveAxis = 1;
  turnAxis = 0;
  galloping = false;
  interactHeld = false;

  private waypoints: Array<readonly [number, number]> = [
    // 出生点即首个航点，从第二段林道开始
    ...PATH_POINTS.slice(1).map((p) => [p[0], p[1]] as const),
    [0, 0] // 终点：古树之心
  ];
  private wpIndex = 0;

  update(_dt: number, knight: KnightController): void {
    const wp = this.waypoints[Math.min(this.wpIndex, this.waypoints.length - 1)];
    const dx = wp[0] - knight.position.x;
    const dz = wp[1] - knight.position.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 7 && this.wpIndex < this.waypoints.length - 1) {
      this.wpIndex++;
    }
    const targetHeading = Math.atan2(dx, dz);
    let diff = targetHeading - knight.heading;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    // 控制器约定：turnAxis>0 = 右转 = heading 减小，故取 -diff
    this.turnAxis = Math.max(-1, Math.min(1, -diff * 2.2));
    this.moveAxis = 1;
    this.galloping = knight.stamina > 30 && Math.abs(diff) < 0.5;
    // 到达终点后原地驻足（怠速展示）
    if (this.wpIndex >= this.waypoints.length - 1 && dist < 8) {
      this.moveAxis = 0;
      this.galloping = false;
    }
  }

  consumePressed(): boolean {
    return false;
  }
}
