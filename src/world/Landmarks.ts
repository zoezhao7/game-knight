import * as THREE from 'three';
import { PALETTE, POSTFX } from '../config/balance';
import { MaterialLibrary, makeBeamGradientTexture } from '../materials/MaterialLibrary';
import { paint, xform, mergeGeos } from './prefabs';
import { mulberry32 } from '../core/noise';

/**
 * 地标系统 —— 古树之心 / 三座能量祭坛 / 腐蚀节点。
 * 对应移植工程中的 Hero Props（独立预制体，带动画状态机）。
 */

/** 发光体配套点光调参（本模块自有常量，不入 balance.ts；均无阴影，全场共 4 盏） */
const TREE_LIGHT = {
  color: 0x86e9ff,      // 苍蓝，匹配树心重燃光柱
  distance: 18,         // 照亮树心/荧光藤区域
  decay: 1.8,           // 轻微距离衰减
} as const;

const SHRINE_LIGHT = {
  color: 0x7fe9ff,      // 匹配悬浮水晶青色
  distance: 12,         // 覆盖祭坛石台范围
  decay: 1.8,
  intensity: 22,        // 点亮后基准强度（坎德拉，物理衰减）
  pulseAmp: 5,          // 随水晶 emissive 同频呼吸幅度
  fadeIn: 0.8,          // 激活后淡入时长（秒）
  dimFactor: 0.06,      // 未激活时的暗淡微光比例
} as const;

/** 近距交互高亮调参（本模块自有常量，不入 balance.ts） */
const HIGHLIGHT = {
  shrineRadius: 8,      // 骑士靠近祭坛触发距离（m）
  treeRadius: 12,       // 骑士靠近古树触发距离（m）
  nodeRadius: 8,        // 骑士靠近腐蚀节点触发距离（m）
  ease: 5,              // 靠近/离开平滑速率（离开自然恢复）
  freqAdd: 2.4,         // 近距时脉冲频率增量（rad/s，呼吸加快）
  lift: 0.4,            // 亮度上浮 +40%（30~50% 区间）
} as const;

const _treePos = new THREE.Vector3(); // 模块级临时向量，避免每帧分配

/**
 * 防御性读取骑士世界坐标（跨代理契约 window.__AZURE__.knightPos 活引用）。
 * 契约未就绪时返回 null —— 调用方跳过近距检测、保持原脉冲逻辑，不得报错。
 */
function readKnightPos(): THREE.Vector3 | null {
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

/** 靠近程度平滑 0→1（进入范围渐亮、离开恢复）。 */
function smoothBoost(cur: number, inRange: boolean, dt: number): number {
  return cur + ((inRange ? 1 : 0) - cur) * Math.min(1, dt * HIGHLIGHT.ease);
}

/* ================= 古树之心 ================= */
export class AncientTree {
  readonly group = new THREE.Group();
  private heartMat: THREE.MeshStandardMaterial;
  private heart: THREE.Mesh;
  private canopyGlow: THREE.MeshBasicMaterial;
  private beam: THREE.Mesh;
  private beamMat: THREE.MeshBasicMaterial;
  private light: THREE.PointLight;
  private ignited = false;
  private igniteBlend = 0;
  private nearBoost = 0;   // 近距交互高亮 0~1（<12m）
  private pulsePhase = 0;  // 相位累积：频率可随近距平滑加快，避免跳相

  constructor(mats: MaterialLibrary, groundY: number) {
    this.group.name = 'ancient-tree';
    // 扭曲树干：分段圆柱逐级偏移
    const trunkParts: THREE.BufferGeometry[] = [];
    let x = 0, z = 0, y = 0;
    for (let i = 0; i < 5; i++) {
      const h = 3.2 - i * 0.25;
      const r0 = 1.7 - i * 0.26;
      const seg = paint(xform(new THREE.CylinderGeometry(r0 * 0.82, r0, h, 7), 0, h / 2, 0, 0, 0, 0.06 * (i % 2 ? -1 : 1)), PALETTE.trunk, 0.04);
      seg.translate(x, y, z);
      trunkParts.push(seg);
      x += Math.sin(i * 1.7) * 0.55;
      z += Math.cos(i * 2.1) * 0.5;
      y += h * 0.94;
    }
    // 树根
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      const root = paint(
        xform(new THREE.CylinderGeometry(0.28, 0.7, 3.2, 5), Math.cos(a) * 2.1, 0.5, Math.sin(a) * 2.1, Math.cos(a + Math.PI / 2) * 0.9, 0, -Math.sin(a + Math.PI / 2) * 0.9),
        0x5d3f2c, 0.03
      );
      trunkParts.push(root);
    }
    const trunk = new THREE.Mesh(mergeGeos(trunkParts), mats.standard('bark', 0xffffff, { vertexColors: true, roughness: 0.95 }));
    trunk.castShadow = true;
    trunk.receiveShadow = true;
    this.group.add(trunk);

    // 巨冠
    const canopyParts: THREE.BufferGeometry[] = [];
    const blobDefs: Array<[number, number, number, number]> = [
      [0, 14.5, 0, 6.2], [4.2, 12.8, 1.5, 4.0], [-4.0, 13.2, -1.2, 4.2], [1.2, 12.4, -3.8, 3.4], [-1.6, 12.6, 3.9, 3.5]
    ];
    blobDefs.forEach(([bx, by, bz, br], i) => {
      canopyParts.push(paint(
        xform(new THREE.IcosahedronGeometry(br, 0), bx, by, bz, i * 0.4, i * 0.7, 0, 1, 0.82, 1),
        [0x5cab52, 0x6fbf5e, 0x4f9a4a, 0x74c264, 0x63b457][i], 0.05
      ));
    });
    const canopy = new THREE.Mesh(mergeGeos(canopyParts), mats.standard('canopy', 0xffffff, { vertexColors: true, roughness: 0.9 }));
    canopy.castShadow = true;
    this.group.add(canopy);

    // 垂挂荧光藤（HDR 提亮发光件，Bloom 阈值 1.0 可选中）
    this.canopyGlow = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false, color: new THREE.Color().setScalar(POSTFX.bloom.emissiveBoost) });
    const vineParts: THREE.BufferGeometry[] = [];
    const rng = mulberry32(42);
    for (let i = 0; i < 22; i++) {
      const a = rng() * Math.PI * 2;
      const rr = 3.2 + rng() * 3.4;
      const len = 1.2 + rng() * 2.6;
      vineParts.push(paint(
        xform(new THREE.CylinderGeometry(0.03, 0.05, len, 4), Math.cos(a) * rr, 12.2 - len / 2, Math.sin(a) * rr),
        0x9fe8ff
      ));
      vineParts.push(paint(xform(new THREE.IcosahedronGeometry(0.12, 0), Math.cos(a) * rr, 12.2 - len, Math.sin(a) * rr), 0xc8f4ff));
    }
    const vines = new THREE.Mesh(mergeGeos(vineParts), this.canopyGlow);
    this.group.add(vines);

    // 树心：嵌入树干的巨晶（初始黯淡）
    this.heartMat = mats.emissive('heart', PALETTE.corePurple, 0.25);
    this.heart = new THREE.Mesh(new THREE.OctahedronGeometry(1.15, 0), this.heartMat);
    this.heart.scale.set(1, 1.5, 1);
    this.heart.position.set(0, 5.2, 2.35);
    this.group.add(this.heart);

    // 重燃光柱（默认隐藏）
    this.beamMat = mats.beam('heart-beam', 0x9fe8ff, 0.55);
    this.beamMat.alphaMap = makeBeamGradientTexture();
    this.beamMat.map = null;
    this.beam = new THREE.Mesh(new THREE.CylinderGeometry(1.6, 2.6, 60, 12, 1, true), this.beamMat);
    this.beam.position.y = 30;
    this.beam.visible = false;
    this.group.add(this.beam);

    // 树心点光：平时熄灭，重燃后随 igniteBlend 淡入并同心晶脉动呼吸
    this.light = new THREE.PointLight(TREE_LIGHT.color, 0, TREE_LIGHT.distance, TREE_LIGHT.decay);
    this.light.position.set(0, 6, 3);
    this.light.castShadow = false;
    this.group.add(this.light);

    this.group.position.y = groundY;
  }

  ignite(): void {
    this.ignited = true;
    this.beam.visible = true;
  }

  update(dt: number, t: number): void {
    // 近距交互高亮（<12m）：树心脉冲频率加快 + 亮度上浮，离开恢复；读不到骑士位置时保持原逻辑
    const kp = readKnightPos();
    const inRange = kp
      ? kp.distanceTo(this.group.getWorldPosition(_treePos)) < HIGHLIGHT.treeRadius
      : false;
    this.nearBoost = smoothBoost(this.nearBoost, inRange, dt);
    this.pulsePhase += dt * (2.2 + HIGHLIGHT.freqAdd * this.nearBoost);
    const pulse = 0.5 + 0.5 * Math.sin(this.pulsePhase);
    const lift = 1 + HIGHLIGHT.lift * this.nearBoost;

    this.heart.rotation.y += dt * 0.6;
    if (this.ignited && this.igniteBlend < 1) {
      this.igniteBlend = Math.min(1, this.igniteBlend + dt / 2.2);
    }
    // 未点燃时基准黯淡，靠近后树心开始明显呼吸（提示可交互）
    this.heartMat.emissiveIntensity =
      (0.25 + this.igniteBlend * (1.5 + pulse * 0.5)) * lift
      + (1 - this.igniteBlend) * this.nearBoost * pulse * 0.25;
    this.light.intensity = this.igniteBlend * (60 + pulse * 25) * lift;
    if (this.beam.visible) {
      this.beam.rotation.y += dt * 0.35;
      this.beamMat.opacity = 0.35 + this.igniteBlend * 0.3 + pulse * 0.08;
    }
  }
}

/* ================= 能量祭坛 ================= */
export class Shrine {
  readonly group = new THREE.Group();
  readonly position: THREE.Vector3;
  private crystal: THREE.Mesh;
  private crystalMat: THREE.MeshStandardMaterial;
  private runeRing: THREE.Mesh;
  private beam: THREE.Mesh;
  private beamMat: THREE.MeshBasicMaterial;
  private light: THREE.PointLight;
  private lit = false;
  private litBlend = 0;
  private nearBoost = 0;   // 近距交互高亮 0~1（<8m）
  private pulsePhase = 0;  // 相位累积：频率可随近距平滑加快，避免跳相

  constructor(mats: MaterialLibrary, x: number, z: number, groundY: number, index: number) {
    this.group.name = `shrine-${index}`;
    this.position = new THREE.Vector3(x, groundY, z);

    // 石台 + 四石柱
    const stoneParts: THREE.BufferGeometry[] = [];
    stoneParts.push(paint(xform(new THREE.CylinderGeometry(2.6, 3.0, 0.6, 8), 0, 0.3, 0), PALETTE.shrineStone, 0.04));
    stoneParts.push(paint(xform(new THREE.CylinderGeometry(2.0, 2.3, 0.35, 8), 0, 0.72, 0), 0xb6c1d1, 0.04));
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      stoneParts.push(paint(
        xform(new THREE.CylinderGeometry(0.22, 0.3, 2.6, 6), Math.cos(a) * 2.2, 1.9, Math.sin(a) * 2.2, 0, 0, 0.05 * (i % 2 ? 1 : -1)),
        PALETTE.shrineStone, 0.05
      ));
    }
    const stone = new THREE.Mesh(mergeGeos(stoneParts), mats.standard('shrine-stone', 0xffffff, { vertexColors: true, roughness: 0.9 }));
    stone.castShadow = true;
    stone.receiveShadow = true;
    this.group.add(stone);

    // 悬浮符文水晶
    this.crystalMat = mats.emissive('shrine-crystal', PALETTE.visorCyan, 0.5);
    this.crystal = new THREE.Mesh(new THREE.OctahedronGeometry(0.62, 0), this.crystalMat);
    this.crystal.scale.set(1, 1.7, 1);
    this.crystal.castShadow = true;
    this.group.add(this.crystal);

    // 地面符文环
    this.runeRing = new THREE.Mesh(
      new THREE.TorusGeometry(1.7, 0.07, 6, 40),
      mats.emissive('rune', PALETTE.visorCyan, 0.3)
    );
    this.runeRing.rotation.x = Math.PI / 2;
    this.runeRing.position.y = 0.95;
    this.group.add(this.runeRing);

    // 点亮光束
    this.beamMat = mats.beam('shrine-beam', 0x7fe9ff, 0.5);
    this.beamMat.alphaMap = makeBeamGradientTexture();
    this.beam = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.9, 46, 10, 1, true), this.beamMat);
    this.beam.position.y = 23;
    this.beam.visible = false;
    this.group.add(this.beam);

    // 水晶配套点光：未激活时仅余微光，setLit 后 0.8s 淡入，无阴影
    this.light = new THREE.PointLight(SHRINE_LIGHT.color, 0, SHRINE_LIGHT.distance, SHRINE_LIGHT.decay);
    this.light.position.set(0, 3.6, 0);
    this.light.castShadow = false;
    this.group.add(this.light);

    this.group.position.set(x, groundY, z);
  }

  setLit(): void {
    this.lit = true;
    this.beam.visible = true;
  }

  get isLit(): boolean {
    return this.lit;
  }

  update(dt: number, t: number): void {
    // 近距交互高亮（<8m）：emissive 脉冲频率加快 + 亮度上浮，离开恢复；读不到骑士位置时保持原逻辑
    const kp = readKnightPos();
    this.nearBoost = smoothBoost(this.nearBoost, kp ? kp.distanceTo(this.position) < HIGHLIGHT.shrineRadius : false, dt);
    const boost = this.nearBoost;
    this.pulsePhase += dt * (3 + HIGHLIGHT.freqAdd * boost);
    const pulse = Math.sin(this.pulsePhase);
    const lift = 1 + HIGHLIGHT.lift * boost;

    const spin = this.lit ? 1.6 : 0.5;
    this.crystal.rotation.y += dt * spin * (1 + boost * 0.8); // 靠近时水晶旋转也略加快
    this.crystal.position.y = 3.6 + Math.sin(t * 1.4 + this.position.x) * 0.25;
    // 未点亮时靠近：基准微光上浮并叠加明显呼吸（提示可交互）
    const target = this.lit
      ? (1.9 + pulse * 0.25) * lift
      : 0.5 * lift + boost * (0.22 + 0.13 * pulse);
    this.crystalMat.emissiveIntensity += (target - this.crystalMat.emissiveIntensity) * Math.min(1, dt * 4);
    (this.runeRing.material as THREE.MeshStandardMaterial).emissiveIntensity = this.lit
      ? 1.6 * lift
      : (0.3 + Math.sin(t * 2 + this.position.z) * 0.12) * lift + boost * 0.15;
    if (this.beam.visible) this.beam.rotation.y += dt * 0.5;
    // 点光：激活后淡入，并与水晶 emissive 同相呼吸；跟随水晶浮动
    if (this.lit && this.litBlend < 1) {
      this.litBlend = Math.min(1, this.litBlend + dt / SHRINE_LIGHT.fadeIn);
    }
    const glow = this.litBlend > 0
      ? this.litBlend * (SHRINE_LIGHT.intensity + pulse * SHRINE_LIGHT.pulseAmp) * (1 + boost * 0.3)
      : SHRINE_LIGHT.intensity * SHRINE_LIGHT.dimFactor * (1 + boost * 2);
    this.light.intensity = glow;
    this.light.position.y = this.crystal.position.y;
  }
}

/* ================= 腐蚀节点 ================= */
export class CorruptionNode {
  readonly group = new THREE.Group();
  readonly position: THREE.Vector3;
  private spikeMat: THREE.MeshStandardMaterial;
  private veinMat: THREE.MeshBasicMaterial;
  private purifiedFlower: THREE.Group | null = null;
  purified = false;
  private nearBoost = 0;   // 近距交互高亮 0~1（<8m）
  private pulsePhase = 0;  // 相位累积：频率可随近距平滑加快，避免跳相

  constructor(mats: MaterialLibrary, x: number, z: number, groundY: number, seed: number) {
    this.group.name = 'corruption';
    this.position = new THREE.Vector3(x, groundY, z);
    const rng = mulberry32(seed);

    // 紫黑晶刺簇
    const spikes: THREE.BufferGeometry[] = [];
    for (let i = 0; i < 5; i++) {
      const a = rng() * Math.PI * 2;
      const rr = rng() * 0.9;
      const h = 1.4 + rng() * 1.6;
      spikes.push(paint(
        xform(new THREE.ConeGeometry(0.32 + rng() * 0.2, h, 5), Math.cos(a) * rr, h / 2 - 0.1, Math.sin(a) * rr, (rng() - 0.5) * 0.5, 0, (rng() - 0.5) * 0.5),
        PALETTE.corruption, 0.05
      ));
    }
    this.spikeMat = mats.standard('corruption', 0xffffff, { vertexColors: true, roughness: 0.55 });
    const spikeMesh = new THREE.Mesh(mergeGeos(spikes), this.spikeMat);
    spikeMesh.castShadow = true;
    this.group.add(spikeMesh);

    // 魔能脉络（无光照亮紫）
    const veins: THREE.BufferGeometry[] = [];
    for (let i = 0; i < 4; i++) {
      const a = rng() * Math.PI * 2;
      veins.push(paint(
        xform(new THREE.TorusGeometry(0.7 + rng() * 0.5, 0.045, 5, 18, Math.PI * (0.7 + rng() * 0.6)), 0, 0.25 + rng() * 0.7, 0, rng() * Math.PI, a, 0),
        PALETTE.corruptionVein
      ));
    }
    this.veinMat = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false, color: new THREE.Color().setScalar(POSTFX.bloom.emissiveBoost) });
    this.group.add(new THREE.Mesh(mergeGeos(veins), this.veinMat));

    this.group.position.set(x, groundY, z);
  }

  /** 净化 → 晶刺化为荧光花丛。 */
  purify(mats: MaterialLibrary): void {
    if (this.purified) return;
    this.purified = true;
    this.group.children.forEach((c) => { (c as THREE.Mesh).visible = false; });
    const flower = new THREE.Group();
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.1, 1.4, 5), mats.standard('pf-stem', 0x5da452));
    stem.position.y = 0.7;
    flower.add(stem);
    const bloom = new THREE.Mesh(new THREE.IcosahedronGeometry(0.42, 0), mats.emissive('pf-bloom', PALETTE.corePurple, 1.8));
    bloom.position.y = 1.55;
    flower.add(bloom);
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * Math.PI * 2;
      const petal = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.6, 4), mats.emissive('pf-petal', 0x9fe8ff, 1.2));
      petal.position.set(Math.cos(a) * 0.5, 0.9, Math.sin(a) * 0.5);
      petal.rotation.z = -Math.cos(a) * 0.8;
      petal.rotation.x = Math.sin(a) * 0.8;
      flower.add(petal);
    }
    this.purifiedFlower = flower;
    this.group.add(flower);
  }

  update(dt: number, t: number): void {
    if (this.purified) {
      if (this.purifiedFlower) {
        this.purifiedFlower.rotation.y += dt * 0.4;
        const s = 1 + Math.sin(t * 2.5) * 0.05;
        this.purifiedFlower.scale.setScalar(s);
      }
      return;
    }
    // 近距交互高亮（<8m）：脉络脉动频率加快 + 亮度上浮，离开恢复；读不到骑士位置时保持原逻辑
    const kp = readKnightPos();
    this.nearBoost = smoothBoost(this.nearBoost, kp ? kp.distanceTo(this.position) < HIGHLIGHT.nodeRadius : false, dt);
    this.pulsePhase += dt * (3.1 + HIGHLIGHT.freqAdd * this.nearBoost);
    // 腐蚀脉动（在 HDR 提亮基准上呼吸）
    const pulse = 0.75 + Math.sin(this.pulsePhase + this.position.x) * 0.35;
    this.veinMat.color.setScalar(POSTFX.bloom.emissiveBoost * pulse * (1 + HIGHLIGHT.lift * this.nearBoost));
    this.group.rotation.y += dt * 0.12;
  }
}
