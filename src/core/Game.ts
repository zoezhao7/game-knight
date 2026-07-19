import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { WORLD, QUEST, KNIGHT, PALETTE, type QualityTier } from '../config/balance';
import { Input } from './Input';
import { AutoPilot, type ControlSource } from './AutoPilot';
import { SoundFX } from './SoundFX';
import { Quality, type PerfSample } from './Quality';
import { PostFX } from './PostFX';
import { MaterialLibrary } from '../materials/MaterialLibrary';
import { Terrain } from '../world/Terrain';
import { Sky } from '../world/Sky';
import { Forest } from '../world/Forest';
import { Particles } from '../world/Particles';
import { AncientTree } from '../world/Landmarks';
import { LightShafts, type LightShaftState } from '../world/LightShafts';
import { QuestSystem, type ObjectiveStage } from '../gameplay/QuestSystem';
import { KnightRig } from '../character/KnightRig';
import { KnightController } from '../character/KnightController';
import { FollowCamera } from '../character/FollowCamera';
import { HUD } from '../ui/HUD';

/**
 * 游戏主循环 —— 渲染器 / 场景装配 / 帧调度 / 事件总线。
 * 对应移植工程中的 GameManager 场景根。
 */
export class Game {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private clock = new THREE.Clock();

  private input = new Input();
  private sfx = new SoundFX();
  private quality = new Quality();
  private mats = new MaterialLibrary();

  private terrain: Terrain;
  private sky: Sky;
  private forest: Forest;
  private particles: Particles;
  private ancientTree: AncientTree;
  private lightShafts: LightShafts;
  private quest: QuestSystem;
  private rig: KnightRig;
  private knight: KnightController;
  private followCam: FollowCamera;
  private hud: HUD;
  private postfx: PostFX;

  private running = false;
  private won = false;
  private autoMode = new URLSearchParams(location.search).has('auto');
  private autopilot = new AutoPilot();
  private winDelay = 0;
  private prevStage: ObjectiveStage = 'collect';
  private idleTime = 0;
  private perfSample: PerfSample | null = null;
  private litShrineIdx = new Set<number>();
  private heartIgnited = false;
  private peakFallSpeed = 0; // 滞空期间峰值下落速度（落地震屏强度依据）

  /** 光柱每帧所需的任务状态快照（事件回调聚合，低成本挂钩）。 */
  private shaftState(): LightShaftState {
    return {
      shrineLit: this.quest.shrinePositions.map((_, i) => this.litShrineIdx.has(i)),
      treeIgnited: this.heartIgnited
    };
  }

  constructor(container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.86; // 故障记录 #4：白昼场景曝光锚点（1.05 过曝发白 → 0.86）
    container.appendChild(this.renderer.domElement);

    this.scene.fog = new THREE.Fog(WORLD.fogColor, WORLD.fogNear, WORLD.fogFar);
    this.scene.background = new THREE.Color(WORLD.horizonColor);
    // 环境光照（IBL）—— 金属装甲在无环境贴图时会发黑（故障记录 #10）
    // RoomEnvironment 满强度 + 半球光叠加会整体洗白，压到 0.5 保留反射层次即可
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.42;
    pmrem.dispose();

    this.camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 600);

    // 后处理管线（Bloom / 分级+暗角 / FXAA），主循环与截图均经此渲染
    this.postfx = new PostFX(this.renderer, this.scene, this.camera);
    // composer 内部多次 render 调用：关闭自动重置，改为每帧手动 reset，
    // 使 renderer.info 统计整帧（场景 + 后处理）的 drawcall/三角形数
    this.renderer.info.autoReset = false;

    // ---- 场景装配 ----
    this.terrain = new Terrain();
    this.scene.add(this.terrain.group);
    this.sky = new Sky((x, z) => this.terrain.getHeight(x, z));
    this.scene.add(this.sky.group);
    this.forest = new Forest(this.terrain);
    this.scene.add(this.forest.group);
    this.particles = new Particles(this.terrain, this.quality.settings.pollen);
    this.scene.add(this.particles.group);

    this.ancientTree = new AncientTree(this.mats, this.terrain.getHeight(0, 0));
    this.scene.add(this.ancientTree.group);

    this.rig = new KnightRig(this.mats);
    this.scene.add(this.rig.group);

    this.quest = new QuestSystem(this.terrain, this.ancientTree, this.particles, this.sfx, {
      onPickup: () => {
        this.sfx.pickup();
        this.rig.flashCores();
        this.hud.toast(`拾取能量晶簇 ×1（现有 ${this.quest.shardsHeld}）`);
      },
      onShrineLit: (pos) => {
        this.sfx.shrineLit();
        this.hud.toast(`祭坛点亮 ${this.quest.shrinesLit}/${QUEST.shrineCount}！`, true);
        // 光柱状态钩子：按位置匹配祭坛序号，点亮后光束淡入增强
        const idx = this.quest.shrinePositions.findIndex((p) => p.distanceToSquared(pos) < 4);
        if (idx >= 0) this.litShrineIdx.add(idx);
      },
      onPurified: () => {
        this.sfx.purified();
        this.rig.flashCores();
        this.hud.toast('腐蚀已净化，大地回馈晶簇 ×1', true);
      },
      onHeartIgnited: () => {
        this.sfx.victory();
        this.hud.toast('古树之心，重燃！', true);
        this.heartIgnited = true; // 古树光柱微幅提亮
        this.winDelay = 3.2;
        this.won = true;
      },
      onDenied: () => {
        this.sfx.denied();
        this.hud.toast('晶簇不足，先去收集吧');
      }
    }, this.mats);
    this.scene.add(this.quest.group);

    // 林间光柱：古树暖金 + 祭坛青蓝（位置取自任务系统，状态经事件回调转发）
    this.lightShafts = new LightShafts(
      (x, z) => this.terrain.getHeight(x, z),
      this.quest.shrinePositions,
      this.ancientTree.group.position
    );
    this.scene.add(this.lightShafts.group);

    // 世界/森林/天空建好后：用真实场景替换 RoomEnvironment 作为 IBL（任务B）
    this.captureEnvironment();

    const allColliders = [...this.forest.colliders, ...this.quest.collidersExtra];
    this.knight = new KnightController(this.terrain, allColliders);
    this.followCam = new FollowCamera(this.camera, this.terrain);

    this.hud = new HUD({
      onStart: () => this.start(),
      onRestart: () => location.reload(),
      onCycleQuality: () => this.quality.cycleTier(),
      onToggleMute: () => {
        this.sfx.setMuted(!this.sfx.isMuted);
        return this.sfx.isMuted;
      },
      onScreenshot: () => this.captureScreenshot()
    });

    this.quality.onTierChange = (t) => this.applyQuality(t);
    this.applyQuality(this.quality.tier);

    // 演示/冒烟模式：?auto=1 跳过开始界面，自动巡游
    if (this.autoMode) {
      this.hud.skipStart();
      this.start();
    }

    window.addEventListener('resize', () => this.onResize());
    this.renderer.setAnimationLoop(() => this.frame());

    // QA 调试句柄（运行时冒烟测试读取状态用）
    const dbg = (window as unknown as { __AZURE__: Record<string, unknown> }).__AZURE__ = {
      knight: this.knight,
      quest: this.quest,
      quality: this.quality,
      renderer: this.renderer,
      scene: this.scene,
      camera: this.camera,
      knightPos: this.knight.position, // 活引用：Controller 每帧原地改写该 Vector3
      getObjectivePos: () => this.objectivePos(),
      frames: 0,
      dtRaw: 0,
      step: (frames: number) => this.debugStep(frames)
    };
    this.dbgHandle = dbg;
  }

  private start(): void {
    this.sfx.init();
    this.input.setEnabled(true);
    this.running = true;
    this.quest.startTime = performance.now();
    this.hud.toast('沿着林道收集晶簇吧，骑士');
  }

  private applyQuality(tier: QualityTier): void {
    const s = this.quality.settings;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, s.pixelRatio));
    this.sky.applyShadowSettings(s.shadowMap, s.shadowRadius);
    this.particles.rebuildPollen(s.pollen, this.terrain);
    this.forest.rebuildGrass(s.grass);
    // 后处理档位联动（Bloom 开关 / MSAA 采样）；pixelRatio 变更需同步 composer 尺寸
    this.postfx.applyTier(tier);
    this.postfx.setSize(window.innerWidth, window.innerHeight);
  }

  private onResize(): void {
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.postfx.setSize(window.innerWidth, window.innerHeight);
  }

  /** 截图素材直出：同一帧内渲染后立即抓取（故障记录 #9）。 */
  private captureScreenshot(): void {
    this.renderer.info.reset();
    this.postfx.render();
    this.renderer.domElement.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `苍蓝骑士-${new Date().toISOString().slice(11, 19).replaceAll(':', '')}.png`;
      a.click();
      URL.revokeObjectURL(a.href);
      this.hud.toast('截图已保存');
    }, 'image/png');
  }

  /**
   * 环境反射升级（任务B）：RoomEnvironment → 真实场景 IBL。
   * 世界/森林/天空建好后，用 CubeCamera 在中心空地边缘上空拍一次 360°
   * （含森林绿意与天空），经 PMREM 预滤波替换 scene.environment。
   * 拍摄时隐藏骑士自身避免自反射伪影；仅初始化拍一次，非每帧。
   */
  private captureEnvironment(): void {
    const cubeRT = new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType });
    const cubeCam = new THREE.CubeCamera(0.5, 600, cubeRT);
    // 空地边缘（避开古树树干 r3.4 与其树冠），高度取林冠中层视角
    const cx = 16;
    const cz = 12;
    cubeCam.position.set(cx, this.terrain.getHeight(cx, cz) + 6.5, cz);

    // 拍摄期间：关色调映射（否则 ACES 被烘进 cubemap，IBL 链路里会二次映射变暗）
    const prevToneMapping = this.renderer.toneMapping;
    const prevEnv = this.scene.environment;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.scene.environment = null; // 避免旧 RoomEnvironment 漏进实拍画面
    this.rig.group.visible = false;
    cubeCam.update(this.renderer, this.scene);
    this.rig.group.visible = true;
    this.renderer.toneMapping = prevToneMapping;
    this.scene.environment = prevEnv;

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const envTex = pmrem.fromCubemap(cubeRT.texture).texture;
    pmrem.dispose();
    cubeRT.dispose();

    this.scene.environment = envTex;
    if (prevEnv) prevEnv.dispose();
    // 实拍森林环境比摄影棚 RoomEnvironment 暗且偏绿：整体强度略补，
    // 白甲 envMapIntensity 克制微调——装甲 luma 必须保持在 Bloom 阈值 1.5 之下
    this.scene.environmentIntensity = 0.6;
    const pearl = this.mats.armor('pearl', PALETTE.armorPearl); // 命中 MaterialLibrary 缓存，与 KnightRig 同一实例
    const shade = this.mats.armor('shade', PALETTE.armorShade);
    pearl.envMapIntensity = 1.15;
    shade.envMapIntensity = 1.0;
  }

  /**
   * 调试契约：当前任务目标世界坐标（Vector3 副本），无目标时返回 null。
   * 只读 QuestSystem 现状；内部列表经防御性取值，结构变化时静默降级。
   */
  private objectivePos(): THREE.Vector3 | null {
    const kp = this.knight.position;
    const nearest = (pts: THREE.Vector3[]): THREE.Vector3 | null => {
      let best: THREE.Vector3 | null = null;
      let bd = Infinity;
      for (const p of pts) {
        if (!p) continue;
        const d = p.distanceToSquared(kp);
        if (d < bd) { bd = d; best = p; }
      }
      return best ? best.clone() : null;
    };

    const stage = this.quest.stage;
    if (stage === 'won') return null;
    if (stage === 'heart') return this.ancientTree.group.position.clone();

    // 防御性读取 QuestSystem 内部目标列表（仅读，不依赖私有类型）
    const internals = this.quest as unknown as {
      shards?: Array<{ taken?: boolean; pos?: THREE.Vector3 }>;
      shrines?: Array<{ isLit?: boolean; position?: THREE.Vector3 }>;
    };
    if (stage === 'shrines') {
      const unlit = Array.isArray(internals.shrines)
        ? internals.shrines.filter((s) => s && !s.isLit && s.position).map((s) => s.position as THREE.Vector3)
        : [];
      return nearest(unlit.length ? unlit : this.quest.shrinePositions);
    }
    // collect：最近的未拾取晶簇；内部列表不可用时降级为最近祭坛
    const shards = Array.isArray(internals.shards)
      ? internals.shards.filter((s) => s && !s.taken && s.pos).map((s) => s.pos as THREE.Vector3)
      : [];
    return nearest(shards.length ? shards : this.quest.shrinePositions);
  }

  private dbgHandle: Record<string, unknown> | null = null;
  private simTime = 0;

  /**
   * QA 确定性模拟钩子：以固定 1/60s 步长同步推进整个玩法管线并渲染一帧。
   * 无头浏览器中 rAF 由合成器按需驱动、无法连续运转，该钩子让冒烟测试与
   * 截图采集在任何环境下都可复现（真实浏览器中游戏循环不受影响）。
   */
  private debugStep(frames: number): void {
    const sdt = 1 / 60;
    for (let i = 0; i < frames; i++) {
      this.simTime += sdt;
      this.autopilot.update(sdt, this.knight);
      const speedBefore = this.knight.speed;
      this.knight.update(sdt, this.autopilot);
      this.knight.applyTo(this.rig.group);
      if (!this.knight.grounded) {
        this.peakFallSpeed = Math.max(this.peakFallSpeed, -this.knight.vertVelocity);
      }
      if (this.knight.consumeLanded()) {
        this.followCam.onLanded(this.peakFallSpeed);
        this.peakFallSpeed = 0;
      }
      if (speedBefore > KNIGHT.walkSpeed * 0.4 && this.knight.speed < speedBefore * 0.93) {
        this.followCam.onCollide(Math.sin(this.knight.heading), Math.cos(this.knight.heading),
          Math.min(1, 0.35 + speedBefore / KNIGHT.gallopSpeed));
      }
      this.rig.update(sdt, this.simTime, {
        speed01: this.knight.speed01,
        turn: this.knight.turnVisual,
        grounded: this.knight.grounded,
        vertVel: this.knight.vertVelocity,
        idleTime: this.knight.speed01 < 0.05 ? this.simTime : 0
      });
      this.quest.update(sdt, this.simTime, this.knight.position, false, false);
      this.particles.update(sdt, this.simTime);
      this.sky.update(sdt, this.knight.position);
      this.lightShafts.update(sdt, this.simTime, this.shaftState());
      this.followCam.update(sdt, this.knight);
    }
    this.renderer.info.reset();
    this.postfx.render();
  }

  private frame(): void {
    const dt = Math.min(this.clock.getDelta(), 0.05);
    const t = this.clock.elapsedTime;
    if (this.dbgHandle) {
      this.dbgHandle.frames = (this.dbgHandle.frames as number) + 1;
      this.dbgHandle.dtRaw = dt;
    }

    if (this.running && !this.won) {
      const controls: ControlSource = this.autoMode ? this.autopilot : this.input;
      if (this.autoMode) this.autopilot.update(dt, this.knight);
      const speedBefore = this.knight.speed; // 碰撞震屏：撞树/撞岩瞬间速度被硬性折损（只读检测）
      this.knight.update(dt, controls);
      this.knight.applyTo(this.rig.group);
      if (!this.knight.grounded) {
        this.peakFallSpeed = Math.max(this.peakFallSpeed, -this.knight.vertVelocity);
      }

      // 蹄尘 / 跳跃落地反馈
      if (this.rig.pollHoofStrike(this.knight.speed01)) {
        const dustPos = this.knight.position.clone();
        dustPos.y = this.terrain.getHeight(dustPos.x, dustPos.z) + 0.15;
        this.particles.burst(dustPos, 0xcbb98a, 4, 1.4, 0.45, 0.7);
      }
      if (this.knight.consumeJumped()) this.sfx.jump();
      if (this.knight.consumeLanded()) {
        this.sfx.land();
        this.particles.burst(this.knight.position.clone(), 0xcbb98a, 14, 3, 0.6);
        this.followCam.onLanded(this.peakFallSpeed); // 落地震屏：振幅随下落速度缩放
        this.peakFallSpeed = 0;
      }
      // 碰撞震屏：正常加/减速单帧折损 <4%，碰撞硬折损 ×0.86（14%），阈值取 7% 无歧义
      if (speedBefore > KNIGHT.walkSpeed * 0.4 && this.knight.speed < speedBefore * 0.93) {
        const strength = Math.min(1, 0.35 + speedBefore / KNIGHT.gallopSpeed);
        this.followCam.onCollide(Math.sin(this.knight.heading), Math.cos(this.knight.heading), strength);
      }

      this.idleTime = this.knight.speed01 < 0.05 ? this.idleTime + dt : 0;
      this.rig.update(dt, t, {
        speed01: this.knight.speed01,
        turn: this.knight.turnVisual,
        grounded: this.knight.grounded,
        vertVel: this.knight.vertVelocity,
        idleTime: this.idleTime
      });

      this.quest.update(dt, t, this.knight.position, controls.interactHeld, controls.consumePressed('KeyE'));

      // 阶段推进提示
      if (this.quest.stage !== this.prevStage) {
        if (this.quest.stage === 'heart') this.hud.toast('三座祭坛全部点亮！回森林中心重燃古树之心', true);
        this.prevStage = this.quest.stage;
      }

      // HUD 状态
      const hs = this.quest.getHudState();
      this.hud.setObjective(hs.main, hs.side);
      this.hud.setPrompt(hs.prompt, hs.promptProgress);
      this.hud.setShards(this.quest.shardsHeld, `祭坛共需 ${QUEST.shardCostPerShrine * QUEST.shrineCount}`);
      this.hud.setStamina(this.knight.stamina / KNIGHT.staminaMax, this.knight.exhausted);
      this.hud.setGallopVignette(this.knight.isGalloping);

      this.input.lateUpdate();
    } else if (this.won) {
      // 胜利后：世界继续呼吸，相机环绕古树
      this.rig.update(dt, t, { speed01: 0, turn: 0, grounded: true, vertVel: 0, idleTime: (this.idleTime += dt) });
      this.quest.update(dt, t, this.knight.position, false, false);
      if (this.winDelay > 0) {
        this.winDelay -= dt;
        if (this.winDelay <= 0) {
          this.hud.showWin(this.quest.winTime, this.quest.purifiedCount, this.quest.shardsHeld);
        }
      }
    } else {
      // 开始界面待机：骑士怠速 + 世界呼吸
      this.rig.update(dt, t, { speed01: 0, turn: 0, grounded: true, vertVel: 0, idleTime: (this.idleTime += dt) });
      this.quest.update(dt, t, this.knight.position, false, false);
    }

    this.particles.update(dt, t);
    this.sky.update(dt, this.knight.position);
    this.lightShafts.update(dt, t, this.shaftState());
    this.followCam.update(dt, this.knight);
    this.hud.update(dt);

    this.renderer.info.reset();
    this.postfx.render();
    this.perfSample = this.quality.sample(dt * 1000, this.renderer.info);
    this.hud.setPerf(this.perfSample);
  }

  get perf(): PerfSample | null {
    return this.perfSample;
  }
}
