import * as THREE from 'three';
import { WORLD, PALETTE } from '../config/balance';
import { fbm2, distToPolyline } from '../core/noise';

/**
 * 程序化地形 —— 高度场 + 顶点色 + 细节贴图 + 顶点 AO + 池塘涟漪。
 * 对应移植工程中的 Unity Terrain：高度图 → fbm 噪声，地表贴图混合 → 顶点色混合。
 * 关键约定：getHeight() 与网格位移使用同一函数，保证玩法层采样与渲染完全一致。
 *
 * 画面优化第三期（本文件独占）：
 *  1) 地面细节纹理：canvas 程序生成可平铺噪声贴图（细颗粒 + 低频斑驳双频叠加），
 *     与顶点色相乘消除近距离纯色感；贴图均值做亮度补偿，不改变整体明度。
 *  2) 顶点 AO：按 4 邻域高度差近似曲率，凹处顶点色压暗 ≤16%，强化地形体积感。
 *  3) 水面涟漪：放射状细分圆盘（1 drawcall），onBeforeCompile 注入 3 组环形
 *     正弦顶点位移（岸边衰减）+ 法线扰动 + 径向泡沫带；材质换低粗糙度
 *     MeshStandardMaterial 反射环境天空，淡青绿与雾色协调。
 */

/** 林道：出生点蜿蜒至森林中心。 */
export const PATH_POINTS: ReadonlyArray<readonly [number, number]> = [
  [0, 158], [14, 118], [-12, 82], [8, 52], [0, 26]
];

const SEED = 20260719;

// ---- 地面细节纹理参数 ----
const DETAIL_REPEAT = 78;            // 细颗粒贴图平铺次数（420m/78 ≈ 5.4m 一砖，颗粒 ≈ 22cm）
const MOTTLE_REPEAT = 9;             // 低频斑驳贴图平铺次数（≈ 47m 一砖，打破平铺感）
const DETAIL_AMP = 0.13;             // 细颗粒明暗幅度（±13%）
const MOTTLE_AMP = 0.15;             // 斑驳明暗幅度（±15%）
const DETAIL_CELLS = 24;             // 细颗粒每砖噪声格数
const MOTTLE_CELLS = 3;              // 斑驳每砖噪声格数

// ---- 顶点 AO 参数（幅度克制） ----
const AO_DEPTH = 2.2;                // 局部凹陷达到全幅度的深度（米）
const AO_STRENGTH = 0.16;            // 最大压暗 16%

// ---- 池塘参数 ----
const POND_X = 68;
const POND_Z = 44;
const POND_RADIUS = 11;

export function baseHeight(x: number, z: number): number {
  const r = Math.sqrt(x * x + z * z);
  // 大起伏 + 小起伏
  let h = (fbm2(x * 0.011, z * 0.011, 4, SEED) - 0.5) * 22;
  h += (fbm2(x * 0.045, z * 0.045, 3, SEED + 7) - 0.5) * 4;
  // 中心空地压平（古树祭场）
  const clearT = smoothstep(WORLD.clearingRadius, WORLD.clearingRadius + 26, r);
  h *= 0.15 + 0.85 * clearT;
  // 边缘山脊合拢，配合雾形成天然边界
  const rim = smoothstep(WORLD.playableRadius - 15, WORLD.playableRadius + 30, r);
  h += rim * 34;
  // 林道压平
  const dPath = distToPolyline(x, z, PATH_POINTS);
  const pathT = smoothstep(7.5, 2.5, dPath);
  h = h * (1 - pathT * 0.55) + pathT * 0.4;
  return h;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** 可平铺 fbm：四角混合法消除 RepeatWrapping 接缝。x,z ∈ [0, period)。 */
function tileableFbm(x: number, z: number, period: number, octaves: number, seed: number): number {
  const u = x / period;
  const v = z / period;
  const a = fbm2(x, z, octaves, seed);
  const b = fbm2(x - period, z, octaves, seed);
  const c = fbm2(x, z - period, octaves, seed);
  const d = fbm2(x - period, z - period, octaves, seed);
  return a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v;
}

/**
 * 生成 256×256 草地细节噪声贴图：亮度在 0.93 附近小幅波动（>1 的分支被 8bit 截断，
 * 故实测均值返回给材质做亮度补偿），通道间加轻微去相关抖动，避免纯灰颗粒。
 */
function makeGroundTexture(cells: number, amp: number, seed: number): { tex: THREE.CanvasTexture; mean: number } {
  const S = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = S;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(S, S);
  const data = img.data;
  let sum = 0;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const nx = (x / S) * cells;
      const nz = (y / S) * cells;
      const n = tileableFbm(nx, nz, cells, 2, seed);
      const j = tileableFbm(nx, nz, cells, 2, seed + 31) - 0.5; // 通道去相关抖动
      const base = 0.93 + (n - 0.5) * 2 * amp;
      sum += base;
      const i = (y * S + x) * 4;
      data[i] = Math.max(0, Math.min(255, Math.round(255 * (base + j * 0.10))));
      data[i + 1] = Math.max(0, Math.min(255, Math.round(255 * (base + j * 0.02))));
      data[i + 2] = Math.max(0, Math.min(255, Math.round(255 * (base - j * 0.08))));
      data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  // 线性色彩空间：作为乘算细节层，纹素值即线性亮度倍率
  tex.colorSpace = THREE.NoColorSpace;
  tex.anisotropy = 4; // 缓解地面掠射角模糊
  return { tex, mean: sum / (S * S) };
}

export class Terrain {
  readonly mesh: THREE.Mesh;
  readonly group = new THREE.Group();
  private waterTime: THREE.IUniform<number> = { value: 0 };

  constructor() {
    const geo = new THREE.PlaneGeometry(WORLD.size, WORLD.size, WORLD.segments, WORLD.segments);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position as THREE.BufferAttribute;
    const colors = new Float32Array(pos.count * 3);
    const heights = new Float32Array(pos.count);
    const cGrassLow = new THREE.Color(PALETTE.grassLow);
    const cGrassHigh = new THREE.Color(PALETTE.grassHigh);
    const cDirt = new THREE.Color(PALETTE.dirt);
    const cRock = new THREE.Color(0x8d99a6);
    const tmp = new THREE.Color();

    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      const h = baseHeight(x, z);
      pos.setY(i, h);
      heights[i] = h;

      // 顶点色：草色随湿度/高度变化；林道染土色；山脊染岩色
      const moist = fbm2(x * 0.03 + 40, z * 0.03 - 17, 3, SEED + 21);
      tmp.lerpColors(cGrassLow, cGrassHigh, Math.max(0, Math.min(1, moist * 1.15 + h * 0.012)));
      const dPath = distToPolyline(x, z, PATH_POINTS);
      const pathT = smoothstep(6, 2, dPath);
      if (pathT > 0) tmp.lerp(cDirt, pathT * 0.85);
      const r = Math.sqrt(x * x + z * z);
      const rimT = smoothstep(WORLD.playableRadius - 10, WORLD.playableRadius + 26, r);
      if (rimT > 0) tmp.lerp(cRock, rimT * 0.8);
      colors[i * 3] = tmp.r;
      colors[i * 3 + 1] = tmp.g;
      colors[i * 3 + 2] = tmp.b;
    }

    // 顶点 AO：曲率近似 —— 低于 4 邻域平均高度的凹处按比例压暗，强化体积感。
    // PlaneGeometry 顶点按行主序 (segments+1)² 排列，rotateX 不改变索引拓扑。
    const W = WORLD.segments + 1;
    for (let iy = 1; iy < W - 1; iy++) {
      for (let ix = 1; ix < W - 1; ix++) {
        const i = iy * W + ix;
        const avg = (heights[i - 1] + heights[i + 1] + heights[i - W] + heights[i + W]) * 0.25;
        const dip = Math.max(0, Math.min(1, (avg - heights[i]) / AO_DEPTH));
        const ao = 1 - dip * AO_STRENGTH;
        colors[i * 3] *= ao;
        colors[i * 3 + 1] *= ao;
        colors[i * 3 + 2] *= ao;
      }
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.computeVertexNormals();

    // 细节贴图（细颗粒 map + 低频斑驳 onBeforeCompile 叠加，双频破平铺）
    const detail = makeGroundTexture(DETAIL_CELLS, DETAIL_AMP, SEED + 101);
    const mottle = makeGroundTexture(MOTTLE_CELLS, MOTTLE_AMP, SEED + 137);
    detail.tex.repeat.set(DETAIL_REPEAT, DETAIL_REPEAT);

    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: detail.tex, // map 与 vertexColors 在着色器中连乘
      roughness: 0.95,
      metalness: 0,
      flatShading: false // 地形保留平滑法线，避免低模地面闪烁（故障记录 #6）
    });
    // 两张贴图均值约 0.93²，整体乘算会压暗地面 → 按实测均值补偿回 1.0
    mat.color.setScalar(Math.min(1.35, Math.max(1, 1 / (detail.mean * mottle.mean))));
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uMottle = { value: mottle.tex };
      shader.fragmentShader = ('uniform sampler2D uMottle;\n' + shader.fragmentShader).replace(
        '#include <map_fragment>',
        `#include <map_fragment>
	diffuseColor.rgb *= texture2D( uMottle, vMapUv * ${(MOTTLE_REPEAT / DETAIL_REPEAT).toFixed(5)} ).rgb;`
      );
    };
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.receiveShadow = true;
    this.mesh.name = 'terrain';
    this.group.add(this.mesh);

    this.buildWaterPond();
  }

  /** 放射状细分圆盘：CircleGeometry 只有一圈边缘顶点，无法承载内部顶点波动。 */
  private buildPondGeometry(radius: number, rings = 26, spokes = 56): THREE.BufferGeometry {
    const verts: number[] = [0, 0, 0];
    const norms: number[] = [0, 1, 0];
    const uvs: number[] = [0.5, 0.5];
    for (let i = 1; i <= rings; i++) {
      const r = (i / rings) * radius;
      for (let j = 0; j < spokes; j++) {
        const a = (j / spokes) * Math.PI * 2;
        const x = Math.cos(a) * r;
        const z = Math.sin(a) * r;
        verts.push(x, 0, z);
        norms.push(0, 1, 0);
        uvs.push(0.5 + x / (radius * 2), 0.5 + z / (radius * 2));
      }
    }
    const idx: number[] = [];
    for (let j = 0; j < spokes; j++) {
      idx.push(0, 1 + ((j + 1) % spokes), 1 + j); // 顶面朝上（+Y CCW）
    }
    for (let i = 0; i < rings - 1; i++) {
      const r0 = 1 + i * spokes;
      const r1 = r0 + spokes;
      for (let j = 0; j < spokes; j++) {
        const j1 = (j + 1) % spokes;
        idx.push(r0 + j, r1 + j1, r1 + j);
        idx.push(r0 + j, r0 + j1, r1 + j1);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(norms, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(idx);
    return geo;
  }

  /** 东侧小池塘 —— 低粗糙度反射天空 + 环形涟漪 + 岸边泡沫，丰富地形层次。 */
  private buildWaterPond(): void {
    const h = baseHeight(POND_X, POND_Z);
    const geo = this.buildPondGeometry(POND_RADIUS);
    // 淡青绿，与雾色 0xc4dcd2 / 天空协调；低粗糙度反射 scene.environment 天空
    const mat = new THREE.MeshStandardMaterial({
      color: 0x8fd2c4,
      transparent: true,
      opacity: 0.78,
      roughness: 0.12,
      metalness: 0.0,
      envMapIntensity: 0.5 // RoomEnvironment 亮斑较强，压低避免水面大块奶白反光
    });
    const R = POND_RADIUS.toFixed(1);
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = this.waterTime;
      shader.vertexShader = ('uniform float uTime;\nvarying vec2 vPondUv;\n' + shader.vertexShader)
        .replace(
          '#include <beginnormal_vertex>',
          `vec3 pondFlat = vec3(position.x, 0.0, position.z);
	float pondR = length(pondFlat.xz);
	float pondAtten = 1.0 - smoothstep(${R} * 0.55, ${R}, pondR); // 岸边衰减
	// 3 组不同频率环形正弦波从中心扩散，总振幅约 2~4cm
	float pondWave = sin(pondR * 2.2 - uTime * 2.0)
	               + 0.6 * sin(pondR * 3.7 - uTime * 2.9 + 1.7)
	               + 0.35 * sin(pondR * 5.9 - uTime * 4.1 + 3.4);
	float pondSlope = ( 2.2 * cos(pondR * 2.2 - uTime * 2.0)
	                  + 2.22 * cos(pondR * 3.7 - uTime * 2.9 + 1.7)
	                  + 2.065 * cos(pondR * 5.9 - uTime * 4.1 + 3.4) ) * 0.022 * pondAtten;
	vec3 pondDir = pondR > 0.001 ? pondFlat / pondR : vec3(0.0, 0.0, 0.0);
	vec3 objectNormal = normalize(vec3(-pondDir.x * pondSlope, 1.0, -pondDir.z * pondSlope));
	vPondUv = position.xz / ${R};`
        )
        .replace(
          '#include <begin_vertex>',
          `vec3 transformed = vec3(position);
	transformed.y += pondWave * 0.022 * pondAtten;`
        );
      shader.fragmentShader = ('uniform float uTime;\nvarying vec2 vPondUv;\n' + shader.fragmentShader)
        .replace(
          '#include <normal_fragment_begin>',
          `#include <normal_fragment_begin>
	{ // 便宜的 view 空间法线扰动：细波纹闪光
	  float pr = length(vPondUv);
	  float nAtten = 1.0 - smoothstep(0.75, 1.0, pr);
	  float n1 = cos(vPondUv.x * 23.0 + uTime * 2.3);
	  float n2 = cos(vPondUv.y * 27.0 - uTime * 1.9 + vPondUv.x * 8.0);
	  normal = normalize(normal + vec3(n1, 0.0, n2) * 0.03 * nAtten);
	}`
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
	{
	  float rad = length(vPondUv);              // 0 圆心 ~1 岸
	  float ang = atan(vPondUv.y, vPondUv.x);
	  float wob = sin(ang * 14.0 + uTime * 1.2 + rad * 22.0) * 0.5 + 0.5;
	  // 岸边白色泡沫带，随时间轻微波动
	  float foam = smoothstep(0.87, 0.98, rad + wob * 0.025) * (0.55 + 0.45 * wob);
	  // 内圈微光涟漪亮纹
	  float glint = smoothstep(0.75, 1.0, sin(rad * 30.0 - uTime * 2.6)) * 0.06 * (1.0 - rad);
	  diffuseColor.rgb *= mix(0.9, 1.08, rad);  // 心深边浅的简化水深
	  diffuseColor.rgb += vec3(glint);
	  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.92, 0.99, 0.98), clamp(foam, 0.0, 1.0) * 0.8);
	  diffuseColor.a = mix(diffuseColor.a, 0.97, clamp(foam, 0.0, 1.0));
	  diffuseColor.a *= 1.0 - smoothstep(0.985, 1.0, rad); // 最外缘柔化，衔接岸坡
	}`
        );
    };
    const pond = new THREE.Mesh(geo, mat);
    pond.position.set(POND_X, h + 0.12, POND_Z);
    pond.name = 'pond';
    // 主循环无 Terrain.update 钩子：渲染回调内自更新涟漪时钟
    pond.onBeforeRender = () => {
      this.waterTime.value = performance.now() * 0.001;
    };
    this.group.add(pond);

    // 池底暗色圆盘，制造水深错觉
    const bed = new THREE.Mesh(
      new THREE.CircleGeometry(POND_RADIUS + 0.4, 28).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: 0x2e5a66, roughness: 1 })
    );
    bed.position.set(POND_X, h - 0.25, POND_Z);
    this.group.add(bed);
  }

  getHeight(x: number, z: number): number {
    return baseHeight(x, z);
  }

  /** 坡度估计：用于战马姿态贴合坡面。 */
  slopeAt(x: number, z: number): { pitch: number; roll: number } {
    const e = 1.2;
    const hC = baseHeight(x, z);
    const hX = baseHeight(x + e, z);
    const hZ = baseHeight(x, z + e);
    return {
      pitch: Math.atan2(hZ - hC, e),
      roll: Math.atan2(hX - hC, e)
    };
  }
}
