import * as THREE from 'three';
import { WORLD } from '../config/balance';
import { mulberry32 } from '../core/noise';

/**
 * 白昼天空 + 全局光照 + 跟随阴影相机。
 * 对应移植工程中的 Lighting Settings / Directional Light / 天空盒。
 * 已知故障记录 #8：阴影相机固定会导致远处阴影丢失 → 每帧平移跟随主角。
 *
 * 高度雾采用实用近似：保留线性雾，另加一层「地面雾」——若干片大面积
 * 半透明白色雾片贴地漂移（普通混合、低透明度、正弦漂移+淡入淡出循环），
 * 营造林间晨雾贴地流动感；不注入场景材质 shader，零编译风险。
 */

/** 地面晨雾调参（本模块自有常量，不入 balance.ts） */
const GROUND_FOG = {
  color: 0xeef6f0,          // 比线性雾 0xc4dcd2 略亮的晨雾白
  opacityMin: 0.05,
  opacityMax: 0.11,
  yMin: 0.7,                // 贴地高度区间（相对地表，米）
  yMax: 1.6,
  scaleWMin: 26, scaleWMax: 46,   // 雾片横向尺寸（米）
  scaleHMin: 7, scaleHMax: 13,
  driftDir: { x: 0.86, z: 0.5 },  // 与植被风场同向（XZ，运行时归一化）
  driftSpeedMin: 0.7, driftSpeedMax: 1.5,  // 米/秒
  driftRangeMin: 6, driftRangeMax: 14,     // 围绕锚点往返漂移的半径
  fadeFreqMin: 0.10, fadeFreqMax: 0.22,    // 淡入淡出角频率（rad/s）
  // 锚点：林道沿途 5 片 + 池塘低洼 2 片 + 远林/祭坛方向 3 片
  spots: [
    [4, 140], [10, 100], [-10, 68], [4, 40], [-6, 20],
    [64, 40], [76, 52],
    [-40, 60], [-70, -26], [14, -100]
  ] as ReadonlyArray<readonly [number, number]>
} as const;

/** 太阳方位：与 DirectionalLight 初始位置、LightShafts 倾斜方向同源（60,95,35），改动需三方同步 */
const SUN_DIR = new THREE.Vector3(60, 95, 35).normalize();

/** 穹顶太阳盘 / 光晕 / 大气辉光调参（本模块自有常量，不入 balance.ts） */
const SUN_VIS = {
  discInnerDeg: 0.5,            // 日盘角半径内沿（全亮）
  discOuterDeg: 0.9,            // 日盘角半径外沿（羽化到 0）
  discColor: 0xfff5e0,          // 暖白
  discIntensity: 1.35,          // 日盘峰值 ≈ Bloom 阈值 1.5 附近：轻微起晕不过曝
  haloColor: 0xffd08c,          // 暖金光晕
  haloIntensity: 0.42,
  haloExp: 90,                  // 指数衰减：半宽 ≈ 7°
  glowIntensity: 0.10,          // 大范围大气辉光（提亮太阳半球）
  glowExp: 3.5,
  pulsePeriod: 75,              // 渐变暖冷脉动周期（s，60s+）
  pulseTintAmp: 0.045           // 脉动幅度 <5%
} as const;

/** 云层漂移调参：沿风场方向（与地面雾片同向 0.86,0.5）环绕大圆周循环 */
const CLOUD_DRIFT = {
  windDir: { x: 0.86, z: 0.5 },   // 与 GROUND_FOG.driftDir 同源（XZ，运行时归一化）
  speedMin: 0.5, speedMax: 1.5,   // 米/秒，逐朵递增
  loopRadius: 320,                // 沿风向往返循环的半幅（米，超出穹顶视野后回绕）
  breathAmp: 0.10,                // 透明度呼吸 ±10%
  breathFreqMin: 0.05, breathFreqMax: 0.12  // 呼吸角频率（rad/s，极缓慢）
} as const;

interface CloudState {
  mat: THREE.SpriteMaterial;
  baseX: number; baseZ: number;   // 锚点（y 不变）
  speed: number;                  // 沿风向漂移速度（米/秒）
  loopLen: number;                // 回绕周期长度（米）
  phase: number;                  // 相位种子
  baseOpacity: number;
  breathFreq: number;
}

interface FogPatch {
  sprite: THREE.Sprite;
  mat: THREE.SpriteMaterial;
  ax: number; az: number;     // 锚点
  baseOpacity: number;
  phase: number;              // 漂移/淡出相位种子
  fadeFreq: number;
  driftFreq: number;          // 正弦漂移角频率（rad/s）
  driftRange: number;         // 正弦漂移振幅（米）
  baseY: number;
}

export class Sky {
  readonly group = new THREE.Group();
  readonly sun: THREE.DirectionalLight;
  private sunSprite: THREE.Sprite;
  private clouds: THREE.Sprite[] = [];
  private cloudMeta: CloudState[] = [];
  private skyMat: THREE.ShaderMaterial;
  private fogPatches: FogPatch[] = [];
  private fogTime = 0;

  constructor(getHeight: (x: number, z: number) => number) {
    // 半球光：蓝天 + 草地反照（与 RoomEnvironment IBL 叠加，故压到 0.5 防环境光过曝）
    const hemi = new THREE.HemisphereLight(0xbcd8ff, 0x7a9a5a, 0.5);
    this.group.add(hemi);

    // 太阳平行光（投影）。强度 1.5：白甲受光面线性 luma 控制在 Bloom 阈值之下
    const sun = new THREE.DirectionalLight(0xfff2d8, 1.5);
    sun.position.set(60, 95, 35);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 20;
    sun.shadow.camera.far = 260;
    const r = 35; // 收紧阴影相机半径：2048 贴图下每米纹素密度翻倍，脚下阴影可辨
    sun.shadow.camera.left = -r;
    sun.shadow.camera.right = r;
    sun.shadow.camera.top = r;
    sun.shadow.camera.bottom = -r;
    // 故障记录 #2：地形阴影波纹 acne → bias / normalBias 联合调校
    // 半径收紧后纹素变小，normalBias 同步下调，避免阴影漏光/悬浮
    sun.shadow.bias = -0.00022;
    sun.shadow.normalBias = 0.35;
    this.sun = sun;
    this.group.add(sun);
    this.group.add(sun.target);

    // 天空穹顶（顶->地平渐变 shader + 太阳盘/光晕/大气辉光 + 极缓慢暖冷脉动）
    const skyGeo = new THREE.SphereGeometry(WORLD.size * 0.95, 24, 14);
    const skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        top: { value: new THREE.Color(WORLD.skyColor) },
        horizon: { value: new THREE.Color(WORLD.horizonColor) },
        sunDir: { value: SUN_DIR.clone() },          // 与 DirectionalLight / LightShafts 同方位
        discColor: { value: new THREE.Color(SUN_VIS.discColor) },
        haloColor: { value: new THREE.Color(SUN_VIS.haloColor) },
        discCos: { value: new THREE.Vector2(         // x: 内沿 cos，y: 外沿 cos
          Math.cos(SUN_VIS.discInnerDeg * Math.PI / 180),
          Math.cos(SUN_VIS.discOuterDeg * Math.PI / 180)
        ) },
        warmth: { value: 0 }                          // 暖冷脉动 -1..1（update 驱动）
      },
      vertexShader: /* glsl */ `
        varying vec3 vPos;
        void main() {
          vPos = position;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 top; uniform vec3 horizon;
        uniform vec3 sunDir; uniform vec3 discColor; uniform vec3 haloColor;
        uniform vec2 discCos; uniform float warmth;
        varying vec3 vPos;
        void main() {
          vec3 dir = normalize(vPos);
          float t = clamp(dir.y * 1.6 + 0.12, 0.0, 1.0);
          // 极缓慢暖冷脉动（幅度 <5%）：晨林光影流动感
          vec3 warmTint = vec3(${(1 + SUN_VIS.pulseTintAmp).toFixed(3)}, 1.0, ${(1 - 2 * SUN_VIS.pulseTintAmp).toFixed(3)});
          vec3 coolTint = vec3(${(1 - SUN_VIS.pulseTintAmp).toFixed(3)}, 1.0, ${(1 + SUN_VIS.pulseTintAmp).toFixed(3)});
          float w = clamp(warmth, -1.0, 1.0);
          vec3 tint = w >= 0.0 ? mix(vec3(1.0), warmTint, w) : mix(vec3(1.0), coolTint, -w);
          vec3 col = mix(horizon, top, pow(t, 0.8)) * tint;
          // 太阳：小角度高亮日盘 + 暖金指数光晕 + 大范围大气辉光
          float ca = dot(dir, sunDir);
          float disc = smoothstep(discCos.y, discCos.x, ca);
          float halo = pow(max(ca, 0.0), ${SUN_VIS.haloExp.toFixed(1)});
          float glow = pow(max(ca, 0.0), ${SUN_VIS.glowExp.toFixed(1)});
          col += haloColor * (glow * ${SUN_VIS.glowIntensity.toFixed(3)});
          col += haloColor * (halo * ${SUN_VIS.haloIntensity.toFixed(3)});
          col += discColor * (disc * ${SUN_VIS.discIntensity.toFixed(3)});
          gl_FragColor = vec4(col, 1.0);
        }`
    });
    this.skyMat = skyMat;
    const dome = new THREE.Mesh(skyGeo, skyMat);
    dome.name = 'sky-dome';
    this.group.add(dome);

    // 太阳盘外围柔光 sprite（HDR 日盘核心由穹顶 shader 提供，此处只留宽幅淡晕，避免盖掉核心亮度）
    const sunTex = this.makeSunTexture();
    this.sunSprite = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: sunTex, color: 0xfff6da, fog: false, depthWrite: false, transparent: true, opacity: 0.38 })
    );
    this.sunSprite.scale.setScalar(84);
    this.sunSprite.position.copy(SUN_DIR).multiplyScalar(WORLD.size * 0.85);
    this.group.add(this.sunSprite);

    // 程序化云朵（漂移元数据：沿风向循环 + 透明度呼吸）
    const cloudTex = this.makeCloudTexture();
    const cloudSeeds: Array<[number, number, number, number]> = [
      [-140, 88, -120, 55], [90, 96, -160, 68], [170, 84, 40, 48],
      [-90, 92, 130, 60], [30, 100, -60, 42], [-180, 86, 10, 52]
    ];
    const cloudRng = mulberry32(20260802);
    for (let i = 0; i < cloudSeeds.length; i++) {
      const [x, y, z, s] = cloudSeeds[i];
      const sp = new THREE.Sprite(
        new THREE.SpriteMaterial({ map: cloudTex, color: 0xffffff, transparent: true, opacity: 0.85, fog: false, depthWrite: false })
      );
      sp.position.set(x, y, z);
      sp.scale.set(s, s * 0.45, 1);
      this.clouds.push(sp);
      this.cloudMeta.push({
        mat: sp.material as THREE.SpriteMaterial,
        baseX: x, baseZ: z,
        speed: CLOUD_DRIFT.speedMin +
          (CLOUD_DRIFT.speedMax - CLOUD_DRIFT.speedMin) * (i / (cloudSeeds.length - 1)),
        loopLen: CLOUD_DRIFT.loopRadius * 2,
        phase: cloudRng() * CLOUD_DRIFT.loopRadius * 2,
        baseOpacity: 0.85,
        breathFreq: CLOUD_DRIFT.breathFreqMin +
          (CLOUD_DRIFT.breathFreqMax - CLOUD_DRIFT.breathFreqMin) * cloudRng()
      });
      this.group.add(sp);
    }

    // ---- 地面雾片：晨雾贴地流动（高度雾的实用近似） ----
    const fogTex = this.makeFogTexture();
    const rng = mulberry32(20260801);
    const lerp = (a: number, b: number, u: number) => a + (b - a) * u;
    for (const [x, z] of GROUND_FOG.spots) {
      const jx = x + (rng() - 0.5) * 8;
      const jz = z + (rng() - 0.5) * 8;
      const mat = new THREE.SpriteMaterial({
        map: fogTex,
        color: GROUND_FOG.color,
        transparent: true,
        opacity: 0, // 首帧 update 时赋值
        depthWrite: false,
        fog: true // 受线性雾调制，远处自然融进雾色
      });
      const sp = new THREE.Sprite(mat);
      const w = lerp(GROUND_FOG.scaleWMin, GROUND_FOG.scaleWMax, rng());
      sp.scale.set(w, lerp(GROUND_FOG.scaleHMin, GROUND_FOG.scaleHMax, rng()), 1);
      sp.position.set(jx, getHeight(jx, jz) + lerp(GROUND_FOG.yMin, GROUND_FOG.yMax, rng()), jz);
      this.fogPatches.push({
        sprite: sp,
        mat,
        ax: jx, az: jz,
        baseOpacity: lerp(GROUND_FOG.opacityMin, GROUND_FOG.opacityMax, rng()),
        phase: rng() * Math.PI * 2,
        fadeFreq: lerp(GROUND_FOG.fadeFreqMin, GROUND_FOG.fadeFreqMax, rng()),
        driftRange: lerp(GROUND_FOG.driftRangeMin, GROUND_FOG.driftRangeMax, rng()),
        driftFreq: 0, // 下方按速度/半径换算
        baseY: sp.position.y
      });
      const patch = this.fogPatches[this.fogPatches.length - 1];
      patch.driftFreq = lerp(GROUND_FOG.driftSpeedMin, GROUND_FOG.driftSpeedMax, rng()) / patch.driftRange;
      this.group.add(sp);
    }
  }

  /** 宽幅软雾贴图：水平拉伸的模糊云团，边缘全羽化。 */
  private makeFogTexture(): THREE.Texture {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 128;
    const ctx = c.getContext('2d')!;
    ctx.filter = 'blur(12px)';
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    const blobs: Array<[number, number, number]> = [
      [52, 78, 30], [92, 62, 36], [136, 70, 40], [178, 60, 34], [214, 80, 26]
    ];
    for (const [x, y, r] of blobs) {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    return new THREE.CanvasTexture(c);
  }

  private makeSunTexture(): THREE.Texture {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const ctx = c.getContext('2d')!;
    const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 64);
    g.addColorStop(0, 'rgba(255,252,235,1)');
    g.addColorStop(0.25, 'rgba(255,244,200,0.9)');
    g.addColorStop(1, 'rgba(255,240,190,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    return new THREE.CanvasTexture(c);
  }

  private makeCloudTexture(): THREE.Texture {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 128;
    const ctx = c.getContext('2d')!;
    ctx.filter = 'blur(10px)';
    ctx.fillStyle = 'rgba(255,255,255,0.95)';
    const blobs: Array<[number, number, number]> = [
      [70, 80, 34], [110, 66, 42], [160, 76, 36], [196, 86, 26], [40, 90, 22]
    ];
    for (const [x, y, r] of blobs) {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    return new THREE.CanvasTexture(c);
  }

  /** 每帧：阴影相机与太阳锚定到主角附近（故障记录 #8 修复），云沿风向漂移，穹顶暖冷脉动。 */
  update(dt: number, focus: THREE.Vector3): void {
    this.sun.position.copy(focus).addScaledVector(SUN_DIR, 120);
    this.sun.target.position.copy(focus);

    this.fogTime += dt;

    // 云：沿风场方向缓慢漂移（逐朵 0.5~1.5 m/s），环绕大圆周循环；透明度 ±10% 极缓慢呼吸
    const cLen = Math.hypot(CLOUD_DRIFT.windDir.x, CLOUD_DRIFT.windDir.z);
    const cDirX = CLOUD_DRIFT.windDir.x / cLen;
    const cDirZ = CLOUD_DRIFT.windDir.z / cLen;
    for (let i = 0; i < this.clouds.length; i++) {
      const c = this.clouds[i];
      const m = this.cloudMeta[i];
      const s = ((this.fogTime * m.speed + m.phase) % m.loopLen) - CLOUD_DRIFT.loopRadius;
      c.position.x = m.baseX + cDirX * s;
      c.position.z = m.baseZ + cDirZ * s;
      m.mat.opacity = m.baseOpacity *
        (1 + CLOUD_DRIFT.breathAmp * Math.sin(this.fogTime * m.breathFreq + m.phase));
    }

    // 穹顶渐变暖冷脉动（周期 75s，幅度 <5%）
    (this.skyMat.uniforms.warmth as { value: number }).value =
      Math.sin(this.fogTime * (Math.PI * 2 / SUN_VIS.pulsePeriod));

    // 地面雾：正弦往返漂移 + 淡入淡出循环（相位逐片错开）
    const fLen = Math.hypot(GROUND_FOG.driftDir.x, GROUND_FOG.driftDir.z);
    const fDirX = GROUND_FOG.driftDir.x / fLen;
    const fDirZ = GROUND_FOG.driftDir.z / fLen;
    for (const p of this.fogPatches) {
      const drift = p.driftRange * Math.sin(this.fogTime * p.driftFreq + p.phase);
      p.sprite.position.x = p.ax + fDirX * drift;
      p.sprite.position.z = p.az + fDirZ * drift;
      p.sprite.position.y = p.baseY + Math.sin(this.fogTime * 0.23 + p.phase * 1.7) * 0.12;
      p.mat.opacity = p.baseOpacity * (0.5 + 0.5 * Math.sin(this.fogTime * p.fadeFreq + p.phase * 1.3));
    }
  }

  applyShadowSettings(mapSize: number, radius: number): void {
    if (this.sun.shadow.mapSize.x !== mapSize) {
      this.sun.shadow.mapSize.set(mapSize, mapSize);
      if (this.sun.shadow.map) {
        this.sun.shadow.map.dispose();
        this.sun.shadow.map = null;
      }
    }
    this.sun.shadow.camera.left = -radius;
    this.sun.shadow.camera.right = radius;
    this.sun.shadow.camera.top = radius;
    this.sun.shadow.camera.bottom = -radius;
    this.sun.shadow.camera.updateProjectionMatrix();
  }
}
