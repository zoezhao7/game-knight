import * as THREE from 'three';
import { PALETTE } from '../config/balance';

/**
 * 材质库 —— 全场景共享材质集中注册，统一色调映射行为并便于 QA 审查。
 * 对应移植工程中的 Materials 资源文件夹（.mat → 程序化材质工厂）。
 * 所有材质 flatShading，营造低多边形童话感。
 */
export class MaterialLibrary {
  private cache = new Map<string, THREE.Material>();

  private keyOf(name: string, params: object): string {
    return name + JSON.stringify(params);
  }

  /** 标准哑光材质（flatShading）。 */
  standard(name: string, color: number, opts: { roughness?: number; metalness?: number; vertexColors?: boolean } = {}): THREE.MeshStandardMaterial {
    const key = this.keyOf(name + color, opts);
    let m = this.cache.get(key) as THREE.MeshStandardMaterial | undefined;
    if (!m) {
      m = new THREE.MeshStandardMaterial({
        color,
        roughness: opts.roughness ?? 0.85,
        metalness: opts.metalness ?? 0.05,
        flatShading: true,
        vertexColors: opts.vertexColors ?? false
      });
      this.cache.set(key, m);
    }
    return m;
  }

  /** 金属装甲（角色用，保持草稿的白亮感）。 */
  armor(name: string, color: number): THREE.MeshStandardMaterial {
    return this.standard(name, color, { roughness: 0.35, metalness: 0.75 });
  }

  /** 自发光材质 —— 能量核 / 目镜 / 水晶 / 荧光植物。
   *  已知故障记录 #4：ACES 下 emissiveIntensity 过高会过曝发白，统一封死在 2.2 以内。 */
  emissive(name: string, color: number, intensity = 1.6): THREE.MeshStandardMaterial {
    const key = this.keyOf('emi' + name + color, { intensity });
    let m = this.cache.get(key) as THREE.MeshStandardMaterial | undefined;
    if (!m) {
      m = new THREE.MeshStandardMaterial({
        color: 0x101018,
        emissive: new THREE.Color(color),
        emissiveIntensity: Math.min(intensity, 2.2),
        roughness: 0.4,
        metalness: 0.1,
        flatShading: true
      });
      this.cache.set(key, m);
    }
    return m;
  }

  /** 加性半透光束/光尘贴图材质（不受雾影响，手动按距离淡出 → 故障记录 #1）。 */
  beam(name: string, color: number, opacity: number): THREE.MeshBasicMaterial {
    const key = this.keyOf('beam' + name + color, { opacity });
    let m = this.cache.get(key) as THREE.MeshBasicMaterial | undefined;
    if (!m) {
      m = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false,
        side: THREE.DoubleSide
      });
      this.cache.set(key, m);
    }
    return m;
  }

  dispose(): void {
    this.cache.forEach((m) => m.dispose());
    this.cache.clear();
  }
}

/** 预生成软圆点贴图（花粉/光尘粒子用），避免依赖外部贴图资源。 */
export function makeSoftDotTexture(size = 64): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.4, 'rgba(255,255,255,0.6)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 预生成垂直渐变贴图（光束用：底部实、顶部淡出）。 */
export function makeBeamGradientTexture(w = 16, h = 128): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d')!;
  const g = ctx.createLinearGradient(0, h, 0, 0);
  g.addColorStop(0, 'rgba(255,255,255,0.9)');
  g.addColorStop(0.55, 'rgba(255,255,255,0.35)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export { PALETTE };
