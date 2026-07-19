import * as THREE from 'three';
import { WORLD, POSTFX } from '../config/balance';
import { mulberry32, distToPolyline } from '../core/noise';
import { Terrain, PATH_POINTS } from './Terrain';
import { PREFABS, type PrefabGeometry } from './prefabs';
import { WIND, applyWindSway, makeWindDepthMaterial, attachWindClock } from './wind';

export interface Collider { x: number; z: number; r: number }

/**
 * 森林散布系统 —— 将预制体以 InstancedMesh 批量铺进场景。
 * 对应移植工程中的 Terrain Detail/Trees 绘制，改为确定性种子散布（可复现、可 QA）。
 * 故障记录 #3：InstancedMesh 默认包围球只含基础几何 → 视锥剔除整批消失，
 * 这里统一 frustumCulled = false（实例分布全图，本就难以剔除）。
 */

interface Placement { x: number; z: number; rot: number; scale: number; tint: THREE.Color }

export class Forest {
  readonly group = new THREE.Group();
  readonly colliders: Collider[] = [];
  private grassMeshes: THREE.Object3D[] = [];
  // 岩石等静态件（原共享 bodyMat 行为，不摆动）
  private rockMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0, flatShading: true });
  // 树冠风摆：低频慢摇，树干由高度权重锁底（wind.ts 注入，保留 flatShading）
  private treeMat = applyWindSway(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0, flatShading: true }), WIND.canopy);
  // 草丛：高频轻颤
  private grassMat = applyWindSway(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0, flatShading: true }), WIND.grass);
  // 荧光花/蘑菇茎叶：极轻微摆动（与荧光件同参数，保证帽随茎动不脱节）
  private floraMat = applyWindSway(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0, flatShading: true }), WIND.flora);
  // 荧光件：HDR 提亮（color 乘算顶点色），使 Bloom 阈值 1.0 可选中；同步微风摆
  private glowMat = applyWindSway(new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false, color: new THREE.Color().setScalar(POSTFX.bloom.emissiveBoost) }), WIND.flora);
  // 树冠阴影同步位移（RGBADepthPacking 与默认阴影管线一致），防止影子留在原地穿帮
  private treeDepthMat = makeWindDepthMaterial(WIND.canopy);

  constructor(private terrain: Terrain) {
    this.group.name = 'forest';
    this.populate();
  }

  private scatterPositions(count: number, seed: number, opts: {
    minCenter?: number; maxR?: number; minPath?: number; avoidPond?: boolean; minH?: number; maxH?: number;
  } = {}): Placement[] {
    const rng = mulberry32(seed);
    const out: Placement[] = [];
    let guard = count * 30;
    while (out.length < count && guard-- > 0) {
      const a = rng() * Math.PI * 2;
      const r = Math.sqrt(rng()) * (opts.maxR ?? WORLD.playableRadius - 8);
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      const centerDist = Math.hypot(x, z);
      if (centerDist < (opts.minCenter ?? WORLD.clearingRadius + 4)) continue;
      if (distToPolyline(x, z, PATH_POINTS) < (opts.minPath ?? 4)) continue;
      if (opts.avoidPond !== false && Math.hypot(x - 68, z - 44) < 14) continue;
      const h = this.terrain.getHeight(x, z);
      if (h < (opts.minH ?? -6) || h > (opts.maxH ?? 9)) continue;
      const tint = new THREE.Color().setHSL(0, 0, 0.9 + rng() * 0.2);
      out.push({ x, z, rot: rng() * Math.PI * 2, scale: 0.8 + rng() * 0.55, tint });
    }
    return out;
  }

  private instantiate(
    prefab: PrefabGeometry,
    placements: Placement[],
    shadows: boolean,
    bodyMat: THREE.Material,
    glowMat: THREE.Material | null = null,
    depthMat: THREE.Material | null = null
  ): void {
    const dummy = new THREE.Object3D();
    const make = (geo: THREE.BufferGeometry, mat: THREE.Material, glow: boolean): THREE.InstancedMesh => {
      const im = new THREE.InstancedMesh(geo, mat, placements.length);
      placements.forEach((p, i) => {
        dummy.position.set(p.x, this.terrain.getHeight(p.x, p.z) - 0.08, p.z);
        dummy.rotation.set(0, p.rot, 0);
        dummy.scale.setScalar(p.scale);
        dummy.updateMatrix();
        im.setMatrixAt(i, dummy.matrix);
        im.setColorAt(i, glow ? new THREE.Color(1, 1, 1).multiplyScalar(1) : p.tint);
      });
      im.instanceMatrix.needsUpdate = true;
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
      im.castShadow = shadows && !glow;
      im.receiveShadow = !glow;
      // 风摆网格：挂共享风钟；投影阴影的本体配发同位移深度材质（树冠阴影不穿帮）
      if (mat.userData.windSway) attachWindClock(im);
      if (!glow && im.castShadow && depthMat) im.customDepthMaterial = depthMat;
      im.frustumCulled = false; // 故障记录 #3
      this.group.add(im);
      return im;
    };
    make(prefab.body, bodyMat, false);
    if (prefab.glow && glowMat) make(prefab.glow, glowMat, true);
  }

  private populate(): void {
    const pine = PREFABS.pine();
    const broadleaf = PREFABS.broadleaf();
    const mushroom = PREFABS.mushroom();
    const flower = PREFABS.flower();
    const rock = PREFABS.rock();

    const pines = this.scatterPositions(150, 101, { minPath: 5 });
    const broadleafs = this.scatterPositions(110, 202, { minPath: 5 });
    const mushrooms = this.scatterPositions(130, 303, { minCenter: WORLD.clearingRadius, minPath: 2.5, maxH: 6 });
    const flowers = this.scatterPositions(170, 404, { minCenter: 8, minPath: 1.5, maxH: 6 });
    const rocks = this.scatterPositions(46, 505, { minPath: 3 });

    this.instantiate(pine, pines, true, this.treeMat, null, this.treeDepthMat);
    this.instantiate(broadleaf, broadleafs, true, this.treeMat, null, this.treeDepthMat);
    this.instantiate(mushroom, mushrooms, false, this.floraMat, this.glowMat);
    this.instantiate(flower, flowers, false, this.floraMat, this.glowMat);
    this.instantiate(rock, rocks, true, this.rockMat);

    for (const p of [...pines, ...broadleafs]) this.colliders.push({ x: p.x, z: p.z, r: 0.62 * p.scale });
    for (const p of rocks) this.colliders.push({ x: p.x, z: p.z, r: 1.15 * p.scale });

    // 边界密林墙（只读远景，不碰撞）
    const wallTree = PREFABS.pine();
    const wall: Placement[] = [];
    const rng = mulberry32(777);
    for (let i = 0; i < 90; i++) {
      const a = (i / 90) * Math.PI * 2 + rng() * 0.06;
      const r = WORLD.playableRadius + 2 + rng() * 16;
      wall.push({
        x: Math.cos(a) * r, z: Math.sin(a) * r,
        rot: rng() * Math.PI * 2, scale: 1.5 + rng() * 1.3,
        tint: new THREE.Color().setHSL(0.33, 0.3, 0.5 + rng() * 0.12)
      });
    }
    this.instantiate(wallTree, wall, false, this.treeMat);

    this.rebuildGrass(520);
  }

  /** 草丛数量随画质档位重建。 */
  rebuildGrass(count: number): void {
    for (const m of this.grassMeshes) {
      this.group.remove(m);
      if (m instanceof THREE.InstancedMesh) m.dispose();
    }
    this.grassMeshes = [];
    const grass = PREFABS.grass();
    const placements = this.scatterPositions(count, 909, { minCenter: 6, minPath: 1.2, maxH: 7 });
    const dummy = new THREE.Object3D();
    const im = new THREE.InstancedMesh(grass.body, this.grassMat, placements.length);
    placements.forEach((p, i) => {
      dummy.position.set(p.x, this.terrain.getHeight(p.x, p.z) - 0.05, p.z);
      dummy.rotation.set(0, p.rot, 0);
      dummy.scale.setScalar(p.scale * 1.15);
      dummy.updateMatrix();
      im.setMatrixAt(i, dummy.matrix);
      im.setColorAt(i, p.tint);
    });
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    im.receiveShadow = true;
    attachWindClock(im); // 共享风钟（草丛 castShadow=false，无需深度材质）
    im.frustumCulled = false;
    this.group.add(im);
    this.grassMeshes.push(im);
  }
}
