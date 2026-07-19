import * as THREE from 'three';
import { QUEST, PALETTE } from '../config/balance';
import { mulberry32 } from '../core/noise';
import { buildShardGeometry } from '../world/prefabs';
import { Shrine, CorruptionNode, AncientTree } from '../world/Landmarks';
import { MaterialLibrary } from '../materials/MaterialLibrary';
import { PATH_POINTS, type Terrain } from '../world/Terrain';
import type { Particles } from '../world/Particles';
import type { SoundFX } from '../core/SoundFX';

/**
 * 任务系统 —— 主线「重燃古树之心」三幕 + 支线「净化腐蚀」。
 * 对应移植工程中的 QuestManager / Interactable 体系。
 *
 * 序幕：收集能量晶簇（每座祭坛需 3 枚）
 * 一幕：为三座祭坛注入能量（按住 E 读条）
 * 终幕：回到森林中心，重燃古树之心
 * 支线：净化 6 处腐蚀节点，每处反哺 1 枚晶簇
 */

export type ObjectiveStage = 'collect' | 'shrines' | 'heart' | 'won';

export interface QuestEvents {
  onPickup: (pos: THREE.Vector3) => void;
  onShrineLit: (pos: THREE.Vector3) => void;
  onPurified: (pos: THREE.Vector3) => void;
  onHeartIgnited: () => void;
  onDenied: () => void;
}

interface Shard {
  mesh: THREE.Mesh;
  pos: THREE.Vector3;
  taken: boolean;
  spin: number;
  magnetT: number;            // 磁吸进度 0~1；-1 = 未启动
  magnetDur: number;          // 本次磁吸时长（秒）
  magnetFrom: THREE.Vector3;  // 磁吸起点（启动瞬间的浮动位置）
  trailAcc: number;           // 拖尾粒子发射计时
}

/** 拾取磁吸调参（本模块自有常量，不入 balance.ts） */
const MAGNET = {
  radius: 3.6,          // 启动磁吸距离（3~4m）
  durationMin: 0.26,    // 磁吸飞行时长（0.25~0.4s，随启动距离微调）
  durationMax: 0.38,
  easePow: 2.2,         // ease-in 加速曲线指数
  chestHeight: 1.9,     // 骑士胸口相对坐骑根节点的高度
  spinBoost: 5.5,       // 磁吸过程自转加速倍率上限
  tiltSpin: 2.4,        // 磁吸过程附加翻滚（视觉拖尾感）
  trailEvery: 0.045,    // 拖尾粒子发射间隔（秒）
  touchDist: 1.2        // 保底直触收集距离（防漏检）
} as const;

const _chest = new THREE.Vector3(); // 模块级临时向量，避免每帧分配

interface ChannelTarget {
  kind: 'shrine' | 'corruption' | 'heart';
  shrine?: Shrine;
  node?: CorruptionNode;
  need: number;
  progress: number;
}

export class QuestSystem {
  readonly group = new THREE.Group();
  stage: ObjectiveStage = 'collect';
  shardsHeld = 0;
  shardsNeeded = QUEST.shardCostPerShrine * QUEST.shrineCount;
  shrinesLit = 0;
  purifiedCount = 0;
  startTime = 0;
  winTime = 0;

  private shards: Shard[] = [];
  private shrines: Shrine[] = [];
  private nodes: CorruptionNode[] = [];
  private channel: ChannelTarget | null = null;
  private shardMat: THREE.MeshStandardMaterial;
  private deniedCooldown = 0;

  constructor(
    private terrain: Terrain,
    private ancientTree: AncientTree,
    private particles: Particles,
    private sfx: SoundFX,
    private events: QuestEvents,
    mats: MaterialLibrary
  ) {
    this.group.name = 'quest';
    this.shardMat = mats.emissive('shard', PALETTE.crystal, 1.9);
    this.placeShards(mats);
    this.placeShrines(mats);
    this.placeCorruption(mats);
  }

  /* ---------------- 布置 ---------------- */
  private ground(x: number, z: number): number {
    return this.terrain.getHeight(x, z);
  }

  private placeShards(mats: MaterialLibrary): void {
    const geo = buildShardGeometry();
    const rng = mulberry32(6161);
    const spots: Array<[number, number]> = [];
    // 林道沿途 6 枚
    for (let i = 0; i < 6; i++) {
      const p = PATH_POINTS[Math.min(i, PATH_POINTS.length - 1)];
      const side = i % 2 ? 1 : -1;
      spots.push([p[0] + side * (5 + rng() * 6), p[1] - 6 - rng() * 8]);
    }
    // 祭坛周边 4 枚 / 野外 4 枚
    spots.push([-72, -22], [-64, -42], [66, 66], [82, 50]);
    for (let i = 0; i < 4; i++) {
      const a = rng() * Math.PI * 2;
      const r = 45 + rng() * 90;
      spots.push([Math.cos(a) * r, Math.sin(a) * r]);
    }
    spots.slice(0, QUEST.shardTotal).forEach(([x, z], i) => {
      const y = this.ground(x, z) + 1.15;
      const mesh = new THREE.Mesh(geo, this.shardMat);
      mesh.position.set(x, y, z);
      mesh.rotation.y = rng() * Math.PI;
      this.group.add(mesh);
      this.shards.push({
        mesh, pos: new THREE.Vector3(x, y, z), taken: false, spin: 0.8 + i * 0.07,
        magnetT: -1, magnetDur: 0.3, magnetFrom: new THREE.Vector3(), trailAcc: 0
      });
    });
  }

  private placeShrines(mats: MaterialLibrary): void {
    const defs: Array<[number, number]> = [[-78, -30], [72, 58], [10, -105]];
    defs.forEach(([x, z], i) => {
      const s = new Shrine(mats, x, z, this.ground(x, z), i);
      this.shrines.push(s);
      this.group.add(s.group);
    });
  }

  private placeCorruption(mats: MaterialLibrary): void {
    const rng = mulberry32(999);
    const defs: Array<[number, number]> = [];
    while (defs.length < QUEST.corruptionCount) {
      const a = rng() * Math.PI * 2;
      const r = 40 + rng() * 115;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      if (Math.hypot(x - 68, z - 44) < 16) continue; // 避开池塘
      if (defs.some(([dx, dz]) => Math.hypot(dx - x, dz - z) < 30)) continue;
      defs.push([x, z]);
    }
    defs.forEach(([x, z], i) => {
      const n = new CorruptionNode(mats, x, z, this.ground(x, z), 5000 + i);
      this.nodes.push(n);
      this.group.add(n.group);
    });
  }

  /** 祭坛位置（供相机/任务指引）。 */
  get shrinePositions(): THREE.Vector3[] {
    return this.shrines.map((s) => s.position);
  }

  /* ---------------- 更新 ---------------- */
  update(dt: number, t: number, knightPos: THREE.Vector3, interactHeld: boolean, interactPressed: boolean): void {
    this.deniedCooldown = Math.max(0, this.deniedCooldown - dt);

    // 晶簇：旋转/浮动/近距磁吸拾取
    for (const sh of this.shards) {
      if (sh.taken) continue;
      // 触发距离用水平面（XZ）判定：避免地形起伏导致晶簇浮动高度差吃掉触发半径
      const dx = knightPos.x - sh.pos.x;
      const dz = knightPos.z - sh.pos.z;
      const d2XZ = dx * dx + dz * dz;
      // 磁吸启动：骑士进入近距（3~4m）
      if (sh.magnetT < 0 && d2XZ < MAGNET.radius * MAGNET.radius) {
        sh.magnetT = 0;
        sh.magnetFrom.copy(sh.mesh.position);
        sh.magnetDur = THREE.MathUtils.clamp(
          MAGNET.durationMin + (Math.sqrt(d2XZ) / MAGNET.radius) * (MAGNET.durationMax - MAGNET.durationMin),
          MAGNET.durationMin, MAGNET.durationMax
        );
        sh.trailAcc = 0;
      }
      if (sh.magnetT >= 0) {
        // 磁吸飞行：ease-in 加速曲线追踪骑士胸口（活目标，骑士移动也能追上）
        sh.magnetT = Math.min(1, sh.magnetT + dt / sh.magnetDur);
        const k = Math.pow(sh.magnetT, MAGNET.easePow);
        _chest.set(knightPos.x, knightPos.y + MAGNET.chestHeight, knightPos.z);
        sh.mesh.position.lerpVectors(sh.magnetFrom, _chest, k);
        // 旋转加速 + 附加翻滚
        sh.mesh.rotation.y += dt * sh.spin * (1 + sh.magnetT * MAGNET.spinBoost);
        sh.mesh.rotation.x += dt * sh.magnetT * MAGNET.tiltSpin;
        // 拖尾：每帧小 burst
        sh.trailAcc += dt;
        if (sh.trailAcc >= MAGNET.trailEvery) {
          sh.trailAcc = 0;
          this.particles.burst(sh.mesh.position, PALETTE.crystal, 1, 0.45, 0.32, 0.25,
            { size: 0.75, gravity: 0, drag: 3.2, fadePow: 1.3 });
        }
        // 接触胸口 → 收集
        if (sh.magnetT >= 1 || sh.mesh.position.distanceToSquared(_chest) < 0.3) {
          this.collectShard(sh);
        }
        continue;
      }
      sh.mesh.rotation.y += dt * sh.spin;
      sh.mesh.position.y = sh.pos.y + Math.sin(t * 2 + sh.pos.x) * 0.18;
      // 保底直触收集（正常流程被 3.6m 磁吸先行拦截，此处仅防漏检）
      if (d2XZ < MAGNET.touchDist * MAGNET.touchDist) this.collectShard(sh);
    }

    // 交互目标检测（就近优先）
    const target = this.findTarget(knightPos);
    if (target) {
      if (interactHeld) {
        target.progress += dt / target.need;
        if (target.kind === 'corruption') this.sfx.purifyTick(target.progress);
        if (target.progress >= 1) this.completeChannel(target);
      } else {
        target.progress = Math.max(0, target.progress - dt * 1.5);
      }
      this.channel = target;
    } else {
      this.channel = null;
    }

    // 场景动画
    for (const s of this.shrines) s.update(dt, t);
    for (const n of this.nodes) n.update(dt, t);
    this.ancientTree.update(dt, t);

    void interactPressed;
  }

  /** 晶簇收集：加大加亮双层光爆 + 计数/任务推进 + 'azure-pickup' 事件（HUD 代理监听，防御性派发）。 */
  private collectShard(sh: Shard): void {
    sh.taken = true;
    sh.mesh.visible = false;
    this.shardsHeld++;
    // 主光爆：复用 burst，更大尺寸/更高亮度/更长拖尾
    this.particles.burst(sh.pos, PALETTE.crystal, 40, 6.2, 1.05, 1.9,
      { size: 1.8, fadePow: 0.85, drag: 1.7, bright: 1.35 });
    // 内层亮核：白亮闪光，瞬间增强光爆观感
    this.particles.burst(sh.mesh.position, 0xeaf6ff, 10, 2.6, 0.45, 1.2,
      { size: 1.15, fadePow: 1.1, bright: 1.2 });
    this.events.onPickup(sh.pos); // 音效钩子保持现状
    try {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('azure-pickup'));
      }
    } catch { /* 静默降级：不依赖监听方就绪 */ }
    this.checkStageAdvance();
  }

  private findTarget(knightPos: THREE.Vector3): ChannelTarget | null {
    const r2 = QUEST.interactRadius * QUEST.interactRadius;
    // 祭坛
    for (const s of this.shrines) {
      if (s.isLit) continue;
      if (knightPos.distanceToSquared(s.position) < r2 * 1.2) {
        const existing = this.channel?.kind === 'shrine' && this.channel.shrine === s ? this.channel.progress : 0;
        return { kind: 'shrine', shrine: s, need: QUEST.channelShrine, progress: existing };
      }
    }
    // 腐蚀
    for (const n of this.nodes) {
      if (n.purified) continue;
      if (knightPos.distanceToSquared(n.position) < r2) {
        const existing = this.channel?.kind === 'corruption' && this.channel.node === n ? this.channel.progress : 0;
        return { kind: 'corruption', node: n, need: QUEST.channelPurify, progress: existing };
      }
    }
    // 古树之心（终幕）
    if (this.stage === 'heart') {
      const heartPos = new THREE.Vector3(0, this.terrain.getHeight(0, 0), 0);
      if (knightPos.distanceToSquared(heartPos) < 144) { // 12m
        const existing = this.channel?.kind === 'heart' ? this.channel.progress : 0;
        return { kind: 'heart', need: QUEST.channelHeart, progress: existing };
      }
    }
    return null;
  }

  private completeChannel(target: ChannelTarget): void {
    target.progress = 0;
    if (target.kind === 'shrine' && target.shrine) {
      if (this.shardsHeld < QUEST.shardCostPerShrine) {
        if (this.deniedCooldown <= 0) {
          this.deniedCooldown = 1.2;
          this.events.onDenied();
        }
        return;
      }
      this.shardsHeld -= QUEST.shardCostPerShrine;
      target.shrine.setLit();
      this.shrinesLit++;
      this.particles.burst(target.shrine.position.clone().add(new THREE.Vector3(0, 3, 0)), 0x7fe9ff, 60, 6, 1.4);
      this.events.onShrineLit(target.shrine.position);
      this.checkStageAdvance();
    } else if (target.kind === 'corruption' && target.node) {
      target.node.purify(new MaterialLibrary());
      this.purifiedCount++;
      this.shardsHeld++;
      this.particles.burst(target.node.position.clone().add(new THREE.Vector3(0, 1.5, 0)), PALETTE.corePurple, 46, 5, 1.2);
      this.events.onPurified(target.node.position);
      this.checkStageAdvance();
    } else if (target.kind === 'heart') {
      this.stage = 'won';
      this.winTime = (performance.now() - this.startTime) / 1000;
      this.ancientTree.ignite();
      this.particles.burst(new THREE.Vector3(0, this.terrain.getHeight(0, 0) + 6, 0), 0x9fe8ff, 120, 9, 2.2);
      this.events.onHeartIgnited();
    }
  }

  private checkStageAdvance(): void {
    if (this.stage === 'collect' && this.shardsHeld >= QUEST.shardCostPerShrine) {
      this.stage = 'shrines';
    }
    if (this.shrinesLit >= QUEST.shrineCount && this.stage !== 'won') {
      this.stage = 'heart';
    }
  }

  /** HUD 状态快照。 */
  getHudState(): { main: string; side: string; prompt: string | null; promptProgress: number; stage: ObjectiveStage } {
    let main = '';
    if (this.stage === 'collect') main = `收集能量晶簇（${this.shardsHeld}/${QUEST.shardCostPerShrine} 启动祭坛）`;
    else if (this.stage === 'shrines') main = `为祭坛注入晶簇能量（${this.shrinesLit}/${QUEST.shrineCount}）`;
    else if (this.stage === 'heart') main = '回到森林中心，重燃古树之心';
    else main = '古树之心已重燃，森林重焕生机';
    const side = `支线 · 净化腐蚀节点 ${this.purifiedCount}/${QUEST.corruptionCount}`;

    let prompt: string | null = null;
    let promptProgress = 0;
    if (this.channel) {
      promptProgress = Math.min(1, this.channel.progress);
      if (this.channel.kind === 'shrine') {
        prompt = this.shardsHeld >= QUEST.shardCostPerShrine
          ? `按住 E 注入晶簇（-${QUEST.shardCostPerShrine}）`
          : `晶簇不足（需 ${QUEST.shardCostPerShrine} 枚，当前 ${this.shardsHeld}）`;
      } else if (this.channel.kind === 'corruption') {
        prompt = '按住 E 净化腐蚀';
      } else {
        prompt = '按住 E 重燃古树之心';
      }
    }
    return { main, side, prompt, promptProgress, stage: this.stage };
  }

  get collidersExtra(): Array<{ x: number; z: number; r: number }> {
    return [
      { x: 0, z: 0, r: 3.4 }, // 古树树干
      ...this.shrines.map((s) => ({ x: s.position.x, z: s.position.z, r: 2.4 })),
      ...this.nodes.filter((n) => !n.purified).map((n) => ({ x: n.position.x, z: n.position.z, r: 1.1 }))
    ];
  }
}
