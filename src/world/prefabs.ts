import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { PALETTE } from '../config/balance';

/**
 * 预制体库 —— 对应移植工程 Assets/Prefabs 目录。
 * 每种植被/岩石预制体输出「受光本体 + 无光照荧光件」两套合并几何，
 * 供 Forest 以 InstancedMesh 批量实例化（每类 1~2 次 drawcall）。
 */

export interface PrefabGeometry {
  /** 受光（Standard, vertexColors）合并几何 */
  body: THREE.BufferGeometry;
  /** 荧光（Basic, vertexColors）合并几何，无则无 */
  glow: THREE.BufferGeometry | null;
  /** 树干碰撞半径（0 = 不参与碰撞） */
  colliderRadius: number;
}

const tmpColor = new THREE.Color();

/** 为几何体填充纯色顶点色（可叠加亮度抖动）。 */
export function paint(geo: THREE.BufferGeometry, color: number, jitter = 0): THREE.BufferGeometry {
  const count = geo.attributes.position.count;
  const arr = new Float32Array(count * 3);
  tmpColor.setHex(color);
  for (let i = 0; i < count; i++) {
    const j = jitter ? (Math.sin(i * 12.9898) * 43758.5453) % 1 * jitter : 0;
    arr[i * 3] = Math.min(1, tmpColor.r + j);
    arr[i * 3 + 1] = Math.min(1, tmpColor.g + j);
    arr[i * 3 + 2] = Math.min(1, tmpColor.b + j);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geo;
}

export function xform(
  geo: THREE.BufferGeometry,
  x = 0, y = 0, z = 0,
  rx = 0, ry = 0, rz = 0,
  sx = 1, sy = sx, sz = sx
): THREE.BufferGeometry {
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz));
  m.compose(new THREE.Vector3(x, y, z), q, new THREE.Vector3(sx, sy, sz));
  geo.applyMatrix4(m);
  return geo;
}

/**
 * 安全合并 —— 移植故障记录：Cylinder/Cone 为索引几何，Icosahedron/Octahedron
 * 为非索引几何，混合合并会被 three 拒绝（返回 null）。统一转非索引后再合并。
 */
export function mergeGeos(list: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const norm = list.map((g) => (g.index ? g.toNonIndexed() : g));
  const merged = mergeGeometries(norm, false);
  if (!merged) throw new Error('prefab merge failed');
  return merged;
}

const merge = mergeGeos;

/* ---------------- 松树 ---------------- */
function buildPine(): PrefabGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(paint(xform(new THREE.CylinderGeometry(0.22, 0.34, 2.2, 6), 0, 1.1, 0), PALETTE.trunk, 0.03));
  const layers: Array<[number, number, number]> = [ // [y, radius, height]
    [2.6, 1.9, 2.4], [4.2, 1.45, 2.1], [5.7, 1.0, 1.8]
  ];
  layers.forEach(([y, r, h], i) => {
    const shade = i === 0 ? PALETTE.pine : 0x4d9450 + i * 0x000802;
    parts.push(paint(xform(new THREE.ConeGeometry(r, h, 7), 0, y, 0), shade, 0.04));
  });
  return { body: merge(parts), glow: null, colliderRadius: 0.55 };
}

/* ---------------- 阔叶树 ---------------- */
function buildBroadleaf(): PrefabGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(paint(xform(new THREE.CylinderGeometry(0.26, 0.42, 2.6, 6), 0, 1.3, 0), PALETTE.trunk, 0.03));
  parts.push(paint(xform(new THREE.IcosahedronGeometry(1.9, 0), 0, 4.1, 0, 0.3, 0.5, 0, 1, 0.85, 1), PALETTE.broadleaf, 0.06));
  parts.push(paint(xform(new THREE.IcosahedronGeometry(1.25, 0), 1.1, 3.3, 0.5, 0, 0.9, 0), 0x74c264, 0.05));
  parts.push(paint(xform(new THREE.IcosahedronGeometry(1.0, 0), -1.0, 3.5, -0.4, 0.4, 0.2, 0), 0x4f9a4a, 0.05));
  return { body: merge(parts), glow: null, colliderRadius: 0.6 };
}

/* ---------------- 荧光蘑菇 ---------------- */
function buildMushroom(): PrefabGeometry {
  const stem = paint(xform(new THREE.CylinderGeometry(0.16, 0.26, 0.9, 6), 0, 0.45, 0), PALETTE.mushroomStem, 0.04);
  const cap = paint(
    xform(new THREE.SphereGeometry(0.62, 8, 5, 0, Math.PI * 2, 0, Math.PI * 0.55), 0, 0.9, 0, 0, 0, 0, 1, 0.72, 1),
    PALETTE.mushroomCap, 0.05
  );
  const dotA = paint(xform(new THREE.SphereGeometry(0.09, 5, 4), 0.3, 1.16, 0.28), 0xd9f7ff);
  const dotB = paint(xform(new THREE.SphereGeometry(0.07, 5, 4), -0.26, 1.2, -0.1), 0xd9f7ff);
  return { body: merge([stem]), glow: merge([cap, dotA, dotB]), colliderRadius: 0 };
}

/* ---------------- 荧光花 ---------------- */
function buildFlower(): PrefabGeometry {
  const stem = paint(xform(new THREE.CylinderGeometry(0.03, 0.05, 0.7, 5), 0, 0.35, 0), 0x4f8f46);
  const leaf = paint(xform(new THREE.ConeGeometry(0.12, 0.4, 4), 0.12, 0.22, 0, 0, 0, -1.1), 0x5da452);
  const orb = paint(xform(new THREE.IcosahedronGeometry(0.16, 0), 0, 0.78, 0), 0xffffff);
  return { body: merge([stem, leaf]), glow: orb, colliderRadius: 0 };
}

/* ---------------- 草丛 ---------------- */
function buildGrass(): PrefabGeometry {
  const blades: THREE.BufferGeometry[] = [];
  const defs: Array<[number, number, number, number]> = [
    [0, 0, 0.5, 0], [0.16, 0.1, 0.42, 0.5], [-0.14, 0.12, 0.46, -0.6], [0.05, -0.14, 0.38, 1.2]
  ];
  for (const [x, z, h, tilt] of defs) {
    blades.push(paint(xform(new THREE.ConeGeometry(0.09, h, 4), x, h / 2, z, tilt * 0.35, 0, tilt * 0.3), PALETTE.grassHigh, 0.07));
  }
  // 实体锥形草叶而非 alpha 贴片 —— 规避透明排序闪烁（故障记录 #5）
  return { body: merge(blades), glow: null, colliderRadius: 0 };
}

/* ---------------- 岩石 ---------------- */
function buildRock(): PrefabGeometry {
  const g = paint(xform(new THREE.IcosahedronGeometry(1, 0), 0, 0.4, 0, 0.4, 0.7, 0.2, 1, 0.72, 1), 0x9aa3ad, 0.08);
  return { body: g, glow: null, colliderRadius: 1.15 };
}

/* ---------------- 能量晶簇（玩法收集物，独立 mesh 用） ---------------- */
export function buildShardGeometry(): THREE.BufferGeometry {
  const main = xform(new THREE.OctahedronGeometry(0.55, 0), 0, 0, 0, 0, 0, 0, 1, 1.6, 1);
  const small = xform(new THREE.OctahedronGeometry(0.24, 0), 0.4, -0.25, 0.15, 0.3, 0.4, 0, 1, 1.4, 1);
  const small2 = xform(new THREE.OctahedronGeometry(0.18, 0), -0.35, -0.3, -0.1, -0.2, 0.8, 0, 1, 1.3, 1);
  return merge([main, small, small2]);
}

/** 预制体注册表 —— QA 脚本据此校验完整性。 */
export const PREFABS: Record<string, () => PrefabGeometry> = {
  pine: buildPine,
  broadleaf: buildBroadleaf,
  mushroom: buildMushroom,
  flower: buildFlower,
  grass: buildGrass,
  rock: buildRock
};
