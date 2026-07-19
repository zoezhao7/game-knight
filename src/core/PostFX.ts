import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { FXAAShader } from 'three/addons/shaders/FXAAShader.js';
import { POSTFX, type QualityTier } from '../config/balance';

/**
 * 色彩分级 + 暗角 —— 轻量 split-tone（阴影偏冷青 / 高光偏暖金）、S-curve 对比度、
 * 饱和度微调与常驻柔和径向暗角。工作在显示空间（OutputPass 的 ACES 色调映射之后、FXAA 之前）。
 */
const GradingShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uShadowTint: { value: new THREE.Vector3(...POSTFX.grading.shadowTint) },
    uHighlightTint: { value: new THREE.Vector3(...POSTFX.grading.highlightTint) },
    uSplit: { value: POSTFX.grading.split },
    uVignette: { value: POSTFX.grading.vignette },
    uVignetteRange: { value: new THREE.Vector2(POSTFX.grading.vignetteStart, POSTFX.grading.vignetteEnd) },
    uContrast: { value: POSTFX.grading.contrast },
    uSaturation: { value: POSTFX.grading.saturation }
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec3 uShadowTint;
    uniform vec3 uHighlightTint;
    uniform float uSplit;
    uniform float uVignette;
    uniform vec2 uVignetteRange;
    uniform float uContrast;
    uniform float uSaturation;
    varying vec2 vUv;

    void main() {
      vec4 texel = texture2D(tDiffuse, vUv);
      vec3 color = texel.rgb;

      // split-tone：按亮度在阴影/高光上做克制乘色
      float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
      float shadowMask = 1.0 - smoothstep(0.05, 0.45, luma);
      float highlightMask = smoothstep(0.45, 0.9, luma);
      color *= mix(vec3(1.0), uShadowTint, shadowMask * uSplit);
      color *= mix(vec3(1.0), uHighlightTint, highlightMask * uSplit);

      // S-curve 对比度：smoothstep 曲线围绕中间调拉伸，把发灰画面拉回（幅度克制）
      vec3 curved = color * color * (3.0 - 2.0 * color);
      color = mix(color, curved, uContrast);

      // 饱和度微调：沿 luma 方向外推
      float l2 = dot(color, vec3(0.2126, 0.7152, 0.0722));
      color = clamp(mix(vec3(l2), color, uSaturation), 0.0, 1.0);

      // 径向暗角：0 中心 → ~1.41 角落，平滑衰减
      float dist = length((vUv - 0.5) * 2.0);
      color *= 1.0 - uVignette * smoothstep(uVignetteRange.x, uVignetteRange.y, dist);

      gl_FragColor = vec4(color, texel.a);
    }
  `
};

/**
 * 后处理管线（画面优化第一期）。
 * 链序：RenderPass → UnrealBloom → OutputPass(ACES + sRGB) → Grading → FXAA。
 *
 * r166 渲染到离屏 render target 时不做色调映射与色彩空间转换，
 * 因此 ACES 由 OutputPass 执行；离屏 target 带 samples（WebGL2 MSAA），
 * 替代 composer 下失效的 renderer antialias。
 */
export class PostFX {
  private renderer: THREE.WebGLRenderer;
  private composer: EffectComposer;
  private bloomPass: UnrealBloomPass;
  private gradingPass: ShaderPass;
  private fxaaPass: ShaderPass;
  private samples: number = POSTFX.tiers.high.msaaSamples;

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera) {
    this.renderer = renderer;
    const size = renderer.getSize(new THREE.Vector2());
    const pr = renderer.getPixelRatio();
    const rt = new THREE.WebGLRenderTarget(size.x * pr, size.y * pr, {
      type: THREE.HalfFloatType,
      samples: this.samples
    });

    this.composer = new EffectComposer(renderer, rt);
    this.composer.addPass(new RenderPass(scene, camera));

    // 阈值提亮路线：只有 toneMapped:false 的自发光高亮件超过 threshold 起晕
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(size.x, size.y),
      POSTFX.bloom.strength,
      POSTFX.bloom.radius,
      POSTFX.bloom.threshold
    );
    this.composer.addPass(this.bloomPass);

    this.composer.addPass(new OutputPass()); // ACES 色调映射 + sRGB 输出

    this.gradingPass = new ShaderPass(GradingShader);
    this.composer.addPass(this.gradingPass);

    this.fxaaPass = new ShaderPass(FXAAShader);
    this.composer.addPass(this.fxaaPass);

    this.updateFxaaResolution(size.x, size.y, pr);
  }

  render(): void {
    this.composer.render();
  }

  setSize(width: number, height: number): void {
    const pr = this.renderer.getPixelRatio();
    this.composer.setPixelRatio(pr);
    this.composer.setSize(width, height);
    this.updateFxaaResolution(width, height, pr);
  }

  /** 画质档联动：启停 Bloom（含强度倍率）、调整离屏 MSAA 采样数。 */
  applyTier(tier: QualityTier): void {
    const cfg = POSTFX.tiers[tier];
    this.bloomPass.enabled = cfg.bloom;
    this.bloomPass.strength = POSTFX.bloom.strength * cfg.bloomScale;

    if (cfg.msaaSamples !== this.samples) {
      this.samples = cfg.msaaSamples;
      // dispose 后下一次渲染按新 samples 重建离屏 framebuffer
      for (const target of [this.composer.renderTarget1, this.composer.renderTarget2]) {
        target.samples = cfg.msaaSamples;
        target.dispose();
      }
    }
  }

  private updateFxaaResolution(width: number, height: number, pixelRatio: number): void {
    const uniforms = this.fxaaPass.uniforms as { resolution: { value: THREE.Vector2 } };
    uniforms.resolution.value.set(1 / (width * pixelRatio), 1 / (height * pixelRatio));
  }
}
