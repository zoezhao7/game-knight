import * as THREE from 'three';
import { PALETTE } from '../config/balance';
import { MaterialLibrary } from '../materials/MaterialLibrary';

/**
 * 苍蓝骑士骨骼 —— 以手绘草稿为蓝本的程序化角色建模 + 程序化动画。
 * 草稿还原要点（docs/角色设计.md 有对照表）：
 *  - 战马：尖耳、棱角头颅、青色发光马眼、缰绳铜环、鬃刺、分节机械腿+圆形关节、
 *          胸口/腰侧紫色能量圆核、多股飘散马尾
 *  - 骑士：圆顺头盔+横向青色目镜、盔侧圆盘、胸甲青色圆核、紫色环纹肩甲、持缰双臂
 *
 * 步态系统（第三期重写，全部程序驱动，无外部动画资源）：
 *  - walk / trot / gallop 三态按速度平滑混合：步态权重、蹄落相位、占空比、步频全部插值；
 *    trot = 对角两拍，gallop = 四拍 + 悬空期（占空比 0.34，末拍后四蹄腾空）；
 *  - 单腿周期 = 支撑期（落地缓冲屈膝 → 加速后扫蹬地）+ 摆动期（高折叠收腿 → 探蹄落地），
 *    膝盖/蹄部两段弯曲分明；
 *  - 脊柱前胸/臀部两个分组反向俯仰 + 位移，与腿相位严格同步（疾驰弓背-伸展循环）；
 *  - 颈头前伸带惯性延迟（减速抬头），鬃刺高频轻颤，马尾三段波动传递；
 *  - 骑士腰部垂直/俯仰双向缓冲，被动跟随马背不僵直；转弯侧倾保留并与步态叠加。
 */

export interface RigAnimState {
  speed01: number;      // 0 怠速 .. 1 全速奔驰
  turn: number;         // -1 左 .. 1 右
  grounded: boolean;
  vertVel: number;      // 跳跃竖直速度（空中姿态）
  idleTime: number;     // 静止累计时长（触发 idle 小动作）
}

interface LegRig {
  hip: THREE.Group;
  knee: THREE.Group;
  hoof: THREE.Mesh;
  index: number;        // 0=左前 1=右前 2=左后 3=右后
  isFront: boolean;
}

/* ===================== 步态参数（集中调参） ===================== */
const GAIT = {
  moveIn: 0.03, moveFull: 0.1,         // 起步/停步过渡带（speed01）
  trotIn: 0.16, trotFull: 0.34,        // walk → trot 过渡带
  gallopIn: 0.56, gallopFull: 0.84,    // trot → gallop 过渡带
  freqWalk: 1.5, freqTrot: 2.15, freqGallop: 2.45,     // 步频 Hz
  dutyWalk: 0.62, dutyTrot: 0.52, dutyGallop: 0.34,    // 触地占空比（疾驰低占空 = 悬空期）
  // 蹄落相位（步幅周期比例，0 = 本腿落地瞬间），腿序 [LF, RF, LH, RH]
  offWalk: [0.25, 0.75, 0.0, 0.5],     // 四拍横序：LH→LF→RH→RF
  offTrot: [0.0, 0.5, 0.5, 0.0],       // 对角两拍：(LF+RH) / (RF+LH)
  offGallop: [0.46, 0.58, 0.0, 0.12],  // 四拍疾驰：LH→RH→LF→RF(领先腿)→悬空
  hipWalk: 0.34, hipTrot: 0.52, hipGallop: 0.74,       // 髋摆幅 rad
  retractBoost: 1.1,                   // 蹬地后伸过冲系数
  stanceEase: 1.75,                    // 支撑期后扫加速指数（>1 = 末端发力感）
  foldWalk: 0.45, foldTrot: 0.75, foldGallop: 1.0,     // 收腿折叠随步态放大
  kneeFoldFront: 1.12, kneeFoldHind: 0.92,             // 摆动期膝折叠峰值 rad
  kneeYield: 0.16,                     // 落地缓冲屈膝
  hoofCounter: 0.55,                   // 蹄部反向补偿（膝/蹄两段弯曲分明）
  hoofPrep: 0.22,                      // 摆动末端探蹄
  weightDamp: 5.5,                     // 步态权重平滑速率 /s
} as const;

/* ===================== 躯干 / 脊柱 ===================== */
const BODY = {
  bounceWalk: 0.02, bounceTrot: 0.045, bounceGallop: 0.075, // 垂直起伏 m
  pitchWalk: 0.008, pitchTrot: 0.02, pitchGallop: 0.05,     // 整体俯仰 rad
  croupPitch: 0.095, croupDrop: 0.06,  // 臀部：蹬地下沉 / 悬空抬起
  croupDrive: 0.035,                   // 臀部蹬地前送
  chestPitch: 0.075, chestLift: 0.035, // 前胸：落地吸收 / 悬空伸展
  walkHipSway: 0.045,                  // 慢走臀部横摇
  rollBase: 0.06, rollSpeed: 0.14,     // 转弯侧倾（保留原手感）
  chestYaw: 0.08,                      // 转弯前胸内扣、臀部反向
  airPitch: 0.014,                     // 跳跃随竖直速度俯仰
} as const;

/* ===================== 颈 / 头 ===================== */
const NECK = {
  baseReach: 0.05, speedReach: 0.3,    // 基础前倾 + 速度前伸
  gallopCycle: 0.17,                   // 疾驰周期性伸颈（前腿落地时最远）
  lagRate: 3.0,                        // 速度惯性延迟 /s
  inertia: 0.5,                        // 减速抬头 / 加速埋头增益
  headNod: 0.08,                       // 疾驰点头
  min: -0.62, max: 0.38,               // 颈俯仰限位
} as const;

/* ===================== 马尾 / 鬃刺 / 耳 ===================== */
const TAIL = {
  baseLift: 0.3, speedLift: 0.65,      // 速度拖尾扬起
  waveAmp: 0.16, waveLag: 0.2,         // 三段波动传递（周期比例/段）
  flutter: 0.05, flutterHz: 7.3,       // 疾驰高频抖动
  idleSway: 1.5,                       // 怠速缓慢摆动 Hz
  turnDrag: 0.2,                       // 转弯外侧甩尾
} as const;
const MANE = { pressBack: 0.3, tremble: 0.055, trembleHz: 23 } as const;
const EAR = { pinBase: -0.08, pinSpeed: -0.32, twitchTo: -0.75, recover: 9 } as const;

/* ===================== 骑士被动跟随 ===================== */
const RIDER = {
  leanBase: 0.07, leanSpeed: 0.22,     // 基础前倾 + 速度前倾
  counterPitch: 0.5,                   // 反向抵消马背俯仰（腰部缓冲）
  lagPitchRate: 5.0, lagYRate: 7.5,    // 跟随延迟（越小越软）
  cushionY: 0.8, maxDrop: 0.09,        // 坐骨垂直缓冲
  headCounter: 0.3,                    // 头部稳定
  armRein: 0.06,                       // 持缰随步幅牵拉
} as const;

const UP = new THREE.Vector3(0, 1, 0);
const tmpA = new THREE.Vector3();
const tmpB = new THREE.Vector3();
const tmpDir = new THREE.Vector3();
const TAU = Math.PI * 2;

const frac = (v: number): number => v - Math.floor(v);
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
/** 周期高斯凸起（步态事件包络用），center/width 为周期比例，自动 wrap。 */
const bump = (c: number, center: number, width: number): number => {
  let d = Math.abs(c - center);
  if (d > 0.5) d = 1 - d;
  const x = d / width;
  return Math.exp(-x * x);
};

export class KnightRig {
  readonly group = new THREE.Group();          // 世界定位由 Controller 负责
  private bob = new THREE.Group();             // 整体起伏/俯仰/侧倾层
  private chestG = new THREE.Group();          // 脊柱前段：前腿 + 颈 + 胸核
  private croupG = new THREE.Group();          // 脊柱后段：后腿 + 尾 + 腰侧核
  private legs: LegRig[] = [];
  private neck!: THREE.Group;
  private head!: THREE.Group;
  private ears: THREE.Mesh[] = [];
  private mane: THREE.Mesh[] = [];
  private tail: THREE.Group[] = [];
  private knightG!: THREE.Group;
  private knightTorso!: THREE.Group;
  private knightHead!: THREE.Group;
  private armL!: THREE.Group;
  private armR!: THREE.Group;
  private coreMats: THREE.MeshStandardMaterial[] = [];
  private reinL!: THREE.Mesh;
  private reinR!: THREE.Mesh;
  private handAnchorL!: THREE.Object3D;
  private handAnchorR!: THREE.Object3D;
  private bitAnchorL!: THREE.Object3D;
  private bitAnchorR!: THREE.Object3D;

  private phase = 0;                 // 主步态相位（弧度，pollHoofStrike 依赖）
  private wWalk = 1;                 // 步态权重（平滑后）
  private wTrot = 0;
  private wGallop = 0;
  private speedLag = 0;              // 惯性速度（颈头/骑士延迟用）
  private riderPitch = 0.07;         // 骑士腰部俯仰缓冲状态
  private riderYLag = 0;             // 骑士坐骨垂直缓冲状态
  private legOut = { hip: 0, knee: 0, hoof: 0 };
  private earTwitchT = 3;
  private coreFlash = 0;

  constructor(mats: MaterialLibrary) {
    this.group.name = 'azure-knight';
    this.bob.name = 'steed-bob';
    // 脊柱两段分组：枢轴贴近躯干表面，小角度旋转不产生明显裂缝
    this.chestG.position.set(0, 1.62, 0.45);
    this.croupG.position.set(0, 1.62, -0.45);
    this.bob.add(this.chestG, this.croupG);
    this.group.add(this.bob);
    const pearl = mats.armor('pearl', PALETTE.armorPearl);
    const shade = mats.armor('shade', PALETTE.armorShade);
    const joint = mats.standard('joint', PALETTE.jointDark, { roughness: 0.45, metalness: 0.7 });
    const cyan = mats.emissive('cyan', PALETTE.visorCyan, 2.0);
    const purple = mats.emissive('purple', PALETTE.corePurple, 1.8);
    this.coreMats.push(cyan, purple);
    const cloth = mats.standard('cloth', 0x5a48a8, { roughness: 0.9 });

    this.buildSteed(pearl, shade, joint, cyan, purple, cloth);
    this.buildKnight(pearl, shade, joint, cyan, purple, cloth);
    this.buildReins(joint);

    this.group.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.castShadow = true;
        o.receiveShadow = false;
      }
    });
  }

  /* ---------------- 机械战马 ---------------- */
  private buildSteed(
    pearl: THREE.Material, shade: THREE.Material, joint: THREE.Material,
    cyan: THREE.Material, purple: THREE.Material, cloth: THREE.Material
  ): void {
    // 躯干（水平胶囊，长轴朝前 = +Z）—— 装甲整体件，保持在 bob 层
    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.46, 1.35, 4, 8), pearl);
    torso.rotation.x = Math.PI / 2;
    torso.position.set(0, 1.62, 0);
    this.bob.add(torso);
    // 背部装甲脊线
    const spine = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.12, 1.3), shade);
    spine.position.set(0, 2.06, 0.05);
    this.bob.add(spine);
    // 胸前紫色能量圆核（草稿胸口圆圈）—— 随前胸分组
    const chestCore = new THREE.Mesh(new THREE.TorusGeometry(0.2, 0.055, 6, 18), purple);
    chestCore.position.set(0, -0.04, 0.5);
    this.chestG.add(chestCore);
    const chestDisk = new THREE.Mesh(new THREE.CircleGeometry(0.13, 12), purple);
    chestDisk.position.set(0, -0.04, 0.51);
    this.chestG.add(chestDisk);
    // 腰侧能量圆核 ×2（草稿臀部圆圈）—— 随臀部分组
    for (const s of [-1, 1]) {
      const flank = new THREE.Mesh(new THREE.TorusGeometry(0.16, 0.045, 6, 16), purple);
      flank.position.set(s * 0.48, 0.1, -0.1);
      flank.rotation.y = Math.PI / 2;
      this.croupG.add(flank);
      const disk = new THREE.Mesh(new THREE.CircleGeometry(0.1, 12), purple);
      disk.position.set(s * 0.485, 0.1, -0.1);
      disk.rotation.y = s * Math.PI / 2;
      this.croupG.add(disk);
    }
    // 颈（两节，前倾）—— 随前胸分组
    this.neck = new THREE.Group();
    this.neck.position.set(0, 0.33, 0.27);
    this.chestG.add(this.neck);
    const neckSeg = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.3, 0.85, 6), pearl);
    neckSeg.position.set(0, 0.36, 0.12);
    neckSeg.rotation.x = 0.42;
    this.neck.add(neckSeg);
    // 鬃刺（草稿锯齿状鬃毛）
    for (let i = 0; i < 4; i++) {
      const spike = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.42 - i * 0.05, 4), i % 2 ? shade : pearl);
      spike.position.set(0, 0.18 + i * 0.2, -0.12 + i * 0.045);
      spike.rotation.x = -0.5;
      this.neck.add(spike);
      this.mane.push(spike);
    }
    // 头
    this.head = new THREE.Group();
    this.head.position.set(0, 0.78, 0.5);
    this.neck.add(this.head);
    const skull = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.34, 0.5), pearl);
    this.head.add(skull);
    const muzzle = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.22, 0.34), shade);
    muzzle.position.set(0, -0.06, 0.38);
    this.head.add(muzzle);
    // 青色发光马眼
    for (const s of [-1, 1]) {
      const eye = new THREE.Mesh(new THREE.SphereGeometry(0.055, 8, 6), cyan);
      eye.position.set(s * 0.15, 0.06, 0.2);
      this.head.add(eye);
    }
    // 尖耳
    for (const s of [-1, 1]) {
      const ear = new THREE.Mesh(new THREE.ConeGeometry(0.06, 0.26, 4), pearl);
      ear.position.set(s * 0.11, 0.28, -0.08);
      ear.rotation.z = -s * 0.18;
      this.head.add(ear);
      this.ears.push(ear);
    }
    // 缰绳铜环（草稿头部系带圆环）
    for (const s of [-1, 1]) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.06, 0.018, 5, 10), joint);
      ring.position.set(s * 0.14, -0.1, 0.32);
      ring.rotation.y = Math.PI / 2;
      this.head.add(ring);
    }
    this.bitAnchorL = new THREE.Object3D();
    this.bitAnchorL.position.set(-0.14, -0.1, 0.32);
    this.head.add(this.bitAnchorL);
    this.bitAnchorR = new THREE.Object3D();
    this.bitAnchorR.position.set(0.14, -0.1, 0.32);
    this.head.add(this.bitAnchorR);

    // 鞍座 + 鞍垫（固定在躯干整体件上）
    const saddle = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.1, 0.55), joint);
    saddle.position.set(0, 2.12, -0.05);
    this.bob.add(saddle);
    const blanket = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.06, 0.7), cloth);
    blanket.position.set(0, 2.06, -0.05);
    this.bob.add(blanket);

    // 多股马尾 —— 根部随臀部分组
    for (let i = 0; i < 3; i++) {
      const seg = new THREE.Group();
      seg.position.set(0, i === 0 ? 0.16 : -0.5, i === 0 ? -0.5 : -0.16);
      const strand = new THREE.Mesh(new THREE.CylinderGeometry(0.09 - i * 0.02, 0.13 - i * 0.02, 0.62, 5), i === 2 ? shade : pearl);
      strand.position.y = -0.28;
      seg.add(strand);
      if (i > 0) this.tail[i - 1].add(seg);
      else this.croupG.add(seg);
      this.tail.push(seg);
    }

    // 四条机械腿（肩/髋关节枢轴）—— 前腿随前胸、后腿随臀部分组
    const legDefs: Array<[number, number, boolean]> = [ // x, z(分组局部), isFront
      [-0.3, 0.17, true], [0.3, 0.17, true],
      [-0.3, -0.17, false], [0.3, -0.17, false]
    ];
    legDefs.forEach(([x, z, isFront], index) => {
      const hip = new THREE.Group();
      hip.position.set(x, -0.17, z);
      (isFront ? this.chestG : this.croupG).add(hip);
      const upper = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.09, 0.62, 6), pearl);
      upper.position.y = -0.31;
      hip.add(upper);
      const hipJoint = new THREE.Mesh(new THREE.SphereGeometry(0.14, 8, 6), joint);
      hip.add(hipJoint);
      const knee = new THREE.Group();
      knee.position.y = -0.62;
      hip.add(knee);
      const kneeJoint = new THREE.Mesh(new THREE.SphereGeometry(0.11, 8, 6), joint);
      knee.add(kneeJoint);
      const lower = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.06, 0.6, 6), shade);
      lower.position.y = -0.3;
      knee.add(lower);
      const hoof = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.12, 0.22), joint);
      hoof.position.set(0, -0.68, 0.03);
      knee.add(hoof);
      this.legs.push({ hip, knee, hoof, index, isFront });
    });
  }

  /* ---------------- 骑士 ---------------- */
  private buildKnight(
    pearl: THREE.Material, shade: THREE.Material, joint: THREE.Material,
    cyan: THREE.Material, purple: THREE.Material, cloth: THREE.Material
  ): void {
    this.knightG = new THREE.Group();
    this.knightG.position.set(0, 2.2, -0.02);
    this.bob.add(this.knightG);
    const knight = this.knightG;

    const pelvis = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.18, 0.26), joint);
    knight.add(pelvis);

    this.knightTorso = new THREE.Group();
    this.knightTorso.position.y = 0.12;
    knight.add(this.knightTorso);
    const abdomen = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.16, 0.2, 6), joint);
    abdomen.position.y = 0.1;
    this.knightTorso.add(abdomen);
    const chest = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.4, 0.3), pearl);
    chest.position.y = 0.42;
    this.knightTorso.add(chest);
    // 胸甲青色圆核（草稿胸口圆）
    const coreRing = new THREE.Mesh(new THREE.TorusGeometry(0.09, 0.026, 6, 14), cyan);
    coreRing.position.set(0, 0.46, 0.16);
    this.knightTorso.add(coreRing);
    const coreDot = new THREE.Mesh(new THREE.CircleGeometry(0.055, 10), cyan);
    coreDot.position.set(0, 0.46, 0.165);
    this.knightTorso.add(coreDot);

    // 头盔（圆顺 + 横向青色目镜 + 盔侧圆盘，忠于草稿）
    this.knightHead = new THREE.Group();
    this.knightHead.position.y = 0.78;
    this.knightTorso.add(this.knightHead);
    const helm = new THREE.Mesh(new THREE.SphereGeometry(0.2, 10, 8), pearl);
    helm.scale.set(0.92, 1.05, 1);
    this.knightHead.add(helm);
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.055, 0.1), cyan);
    visor.position.set(0, 0.03, 0.15);
    this.knightHead.add(visor);
    for (const s of [-1, 1]) {
      const disk = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.03, 10), shade);
      disk.position.set(s * 0.19, 0, 0);
      disk.rotation.z = Math.PI / 2;
      this.knightHead.add(disk);
    }
    const jawGuard = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.09, 0.14), shade);
    jawGuard.position.set(0, -0.11, 0.09);
    this.knightHead.add(jawGuard);

    // 肩甲 + 紫色环纹（草稿右肩大圆环）
    for (const s of [-1, 1]) {
      const pauldron = new THREE.Mesh(new THREE.SphereGeometry(0.15, 8, 6, 0, Math.PI * 2, 0, Math.PI * 0.6), pearl);
      pauldron.position.set(s * 0.28, 0.6, 0);
      this.knightTorso.add(pauldron);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.08, 0.02, 5, 12), purple);
      ring.position.set(s * 0.36, 0.58, 0);
      ring.rotation.y = Math.PI / 2;
      this.knightTorso.add(ring);
    }

    // 双臂持缰（前伸握持姿态）
    const mkArm = (s: number): THREE.Group => {
      const shoulder = new THREE.Group();
      shoulder.position.set(s * 0.28, 0.55, 0);
      this.knightTorso.add(shoulder);
      const upperArm = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.05, 0.3, 6), pearl);
      upperArm.position.y = -0.15;
      shoulder.add(upperArm);
      const elbow = new THREE.Group();
      elbow.position.y = -0.3;
      shoulder.add(elbow);
      const forearm = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.045, 0.28, 6), shade);
      forearm.position.y = -0.14;
      elbow.add(forearm);
      const hand = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.09, 0.1), joint);
      hand.position.y = -0.3;
      elbow.add(hand);
      // 基础持缰姿态
      shoulder.rotation.set(-0.5, 0, -s * 0.25);
      elbow.rotation.set(-0.55, 0, s * 0.1);
      return elbow;
    };
    this.armL = mkArm(-1);
    this.armR = mkArm(1);
    this.handAnchorL = new THREE.Object3D();
    this.handAnchorL.position.y = -0.32;
    this.armL.add(this.handAnchorL);
    this.handAnchorR = new THREE.Object3D();
    this.handAnchorR.position.y = -0.32;
    this.armR.add(this.handAnchorR);

    // 双腿跨骑
    for (const s of [-1, 1]) {
      const thigh = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.06, 0.34, 6), pearl);
      thigh.position.set(s * 0.24, -0.14, 0.05);
      thigh.rotation.set(0.5, 0, s * 0.75);
      knight.add(thigh);
      const shin = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.05, 0.32, 6), shade);
      shin.position.set(s * 0.38, -0.36, 0.12);
      shin.rotation.set(-0.35, 0, s * 0.15);
      knight.add(shin);
      const boot = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.09, 0.2), joint);
      boot.position.set(s * 0.4, -0.52, 0.16);
      knight.add(boot);
    }
    // 腰间摆甲
    const skirt = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.26, 0.16, 6, 1, true), cloth);
    skirt.position.y = -0.02;
    knight.add(skirt);
  }

  /* ---------------- 缰绳（单位圆柱复用，故障记录 #7） ---------------- */
  private buildReins(joint: THREE.Material): void {
    const geo = new THREE.CylinderGeometry(0.022, 0.022, 1, 5);
    this.reinL = new THREE.Mesh(geo, joint);
    this.reinR = new THREE.Mesh(geo, joint);
    this.reinL.castShadow = false;
    this.reinR.castShadow = false;
    this.group.add(this.reinL, this.reinR);
  }

  private setReinBetween(mesh: THREE.Mesh, from: THREE.Object3D, to: THREE.Object3D): void {
    from.getWorldPosition(tmpA);
    to.getWorldPosition(tmpB);
    this.group.worldToLocal(tmpA);
    this.group.worldToLocal(tmpB);
    tmpDir.subVectors(tmpB, tmpA);
    const len = Math.max(tmpDir.length(), 0.001);
    mesh.position.copy(tmpA).addScaledVector(tmpDir, 0.5);
    mesh.quaternion.setFromUnitVectors(UP, tmpDir.normalize());
    mesh.scale.set(1, len, 1);
  }

  /** 拾取/净化反馈：能量核短促增亮。 */
  flashCores(): void {
    this.coreFlash = 1;
  }

  /** 蹄击节拍（供扬尘/音效用）：相位每过半周期返回 true 一次。 */
  private lastHalfPhase = 0;
  pollHoofStrike(speed01: number): boolean {
    if (speed01 < 0.15) return false;
    const half = Math.floor(this.phase / Math.PI);
    if (half !== this.lastHalfPhase) {
      this.lastHalfPhase = half;
      return true;
    }
    return false;
  }

  /**
   * 单腿步态周期。p∈[0,1)，0 = 落地瞬间。
   * 支撑期 [0,duty)：髋由前摆限位后扫、按 stanceEase 指数末端加速（蹬地发力），
   * 膝先缓冲微屈再蹬直；
   * 摆动期 (duty,1)：髋 smoothstep 回摆前伸，膝高折叠收腿（前腿峰值更高更早），
   * 蹄部反向补偿 + 末端探蹄，膝/蹄两段弯曲分明。曲线在落地/离地边界均连续。
   */
  private legCycle(p: number, duty: number, hipAmp: number, foldAmp: number, yieldAmp: number, prepAmp: number): void {
    const o = this.legOut;
    let v = 0; // 摆动进度（支撑期保持 0）
    if (p < duty) {
      const u = p / duty;
      o.hip = hipAmp * (-1 + (1 + GAIT.retractBoost) * Math.pow(u, GAIT.stanceEase));
      const yu = Math.min(u / 0.3, 1);
      o.knee = yieldAmp * Math.sin(yu * Math.PI);
    } else {
      v = (p - duty) / (1 - duty);
      const s = v * v * (3 - 2 * v);
      o.hip = hipAmp * (GAIT.retractBoost - (1 + GAIT.retractBoost) * s);
      const fold = Math.sin(Math.PI * Math.pow(v, 0.92));
      o.knee = foldAmp * Math.pow(Math.max(0, fold), 1.05);
    }
    const prep = prepAmp * THREE.MathUtils.smoothstep(v, 0.7, 0.88) * (1 - THREE.MathUtils.smoothstep(v, 0.93, 1));
    o.hoof = -o.knee * GAIT.hoofCounter + prep;
  }

  update(dt: number, t: number, s: RigAnimState): void {
    const speed01 = clamp01(s.speed01);

    /* ---- 步态权重：walk / trot / gallop 按速度平滑混合 ---- */
    const mTrot = THREE.MathUtils.smoothstep(speed01, GAIT.trotIn, GAIT.trotFull);
    const mGallop = THREE.MathUtils.smoothstep(speed01, GAIT.gallopIn, GAIT.gallopFull);
    const k = Math.min(1, dt * GAIT.weightDamp);
    this.wWalk += ((1 - mTrot) - this.wWalk) * k;
    this.wTrot += ((mTrot * (1 - mGallop)) - this.wTrot) * k;
    this.wGallop += (mGallop - this.wGallop) * k;
    const { wWalk, wTrot, wGallop } = this;

    /* ---- 速度惯性（颈头 / 骑士延迟用；减速时 inertia>0 → 抬头） ---- */
    this.speedLag += (speed01 - this.speedLag) * Math.min(1, dt * NECK.lagRate);
    const inertia = this.speedLag - speed01;

    /* ---- 主相位推进（步频随步态插值） ---- */
    const move = THREE.MathUtils.smoothstep(speed01, GAIT.moveIn, GAIT.moveFull);
    const freq = wWalk * GAIT.freqWalk + wTrot * GAIT.freqTrot + wGallop * GAIT.freqGallop;
    this.phase += dt * freq * TAU * move;
    const cycle = frac(this.phase / TAU);

    /* ---- 腿：四拍相位 + 支撑/摆动两段周期 ---- */
    const duty = wWalk * GAIT.dutyWalk + wTrot * GAIT.dutyTrot + wGallop * GAIT.dutyGallop;
    const hipAmp = (wWalk * GAIT.hipWalk + wTrot * GAIT.hipTrot + wGallop * GAIT.hipGallop) * move;
    const foldGait = wWalk * GAIT.foldWalk + wTrot * GAIT.foldTrot + wGallop * GAIT.foldGallop;
    const yieldAmp = GAIT.kneeYield * move;
    const prepAmp = GAIT.hoofPrep * move;
    for (const leg of this.legs) {
      if (!s.grounded) {
        // 跳跃收腿姿态（保留原行为）
        const jk = Math.min(1, dt * 10);
        const tuck = leg.isFront ? -0.7 : 0.55;
        leg.hip.rotation.x += (tuck - leg.hip.rotation.x) * jk;
        leg.knee.rotation.x += ((leg.isFront ? 1.1 : 0.5) - leg.knee.rotation.x) * jk;
        leg.hoof.rotation.x += (0 - leg.hoof.rotation.x) * jk;
        continue;
      }
      const off = wWalk * GAIT.offWalk[leg.index] + wTrot * GAIT.offTrot[leg.index] + wGallop * GAIT.offGallop[leg.index];
      const p = frac(cycle + off);
      const foldAmp = (leg.isFront ? GAIT.kneeFoldFront : GAIT.kneeFoldHind) * foldGait * move;
      this.legCycle(p, duty, hipAmp, foldAmp, yieldAmp, prepAmp);
      leg.hip.rotation.x = this.legOut.hip;
      leg.knee.rotation.x = this.legOut.knee;
      leg.hoof.rotation.x = this.legOut.hoof;
    }

    /* ---- 躯干起伏 / 俯仰 / 转弯侧倾（保留） ---- */
    const bounce = move * (
      wWalk * BODY.bounceWalk * Math.abs(Math.sin(TAU * cycle)) +
      wTrot * BODY.bounceTrot * Math.abs(Math.sin(TAU * cycle)) +
      wGallop * BODY.bounceGallop * (bump(cycle, 0.94, 0.15) + 0.5 * bump(cycle, 0.3, 0.2))
    );
    this.bob.position.y = bounce + (s.grounded ? 0 : 0.12);
    this.bob.rotation.x = move * (
      wWalk * BODY.pitchWalk * Math.sin(TAU * cycle * 2) +
      wTrot * BODY.pitchTrot * Math.sin(TAU * cycle * 2 + 0.6) +
      wGallop * BODY.pitchGallop * Math.sin(TAU * (cycle - 0.32))
    ) - speed01 * 0.02
      + (s.grounded ? 0 : THREE.MathUtils.clamp(-s.vertVel * BODY.airPitch, -0.12, 0.16));
    this.bob.rotation.z += ((-s.turn * (BODY.rollBase + speed01 * BODY.rollSpeed)) - this.bob.rotation.z) * Math.min(1, dt * 6);

    /* ---- 脊柱弓背-伸展：臀部蹬地下沉、前胸落地吸收，悬空期反向伸展 ---- */
    const croupDrive = Math.cos(TAU * (cycle - 0.12));   // 后腿支撑中点 cycle≈0.12 臀部最低
    this.croupG.rotation.x = -move * (
      wGallop * BODY.croupPitch * croupDrive +
      wTrot * BODY.croupPitch * 0.45 * Math.sin(TAU * cycle * 2 - 1.2)
    );
    this.croupG.position.y = 1.62 - move * wGallop * BODY.croupDrop * (0.5 + 0.5 * croupDrive);
    this.croupG.position.z = -0.45 + move * wGallop * BODY.croupDrive * Math.sin(TAU * (cycle - 0.05));
    this.croupG.rotation.z = move * wWalk * BODY.walkHipSway * Math.sin(TAU * cycle);
    const chestDrive = Math.cos(TAU * (cycle - 0.62));   // 前腿支撑中点 cycle≈0.62 前胸下沉
    this.chestG.rotation.x = move * (
      wGallop * BODY.chestPitch * chestDrive +
      wTrot * BODY.chestPitch * 0.4 * Math.sin(TAU * cycle * 2 + 0.4)
    );
    this.chestG.position.y = 1.62 + move * wGallop * BODY.chestLift * (bump(cycle, 0.9, 0.16) - 0.6 * bump(cycle, 0.62, 0.15));
    this.chestG.rotation.y += ((s.turn * BODY.chestYaw * speed01) - this.chestG.rotation.y) * Math.min(1, dt * 5);
    this.croupG.rotation.y = -this.chestG.rotation.y * 0.5;

    /* ---- 颈头：前伸带惯性，减速抬头；疾驰周期性伸颈点头 ---- */
    const idleLook = Math.sin(s.idleTime * 0.7) * 0.35 * (1 - speed01);
    const reachCycle = NECK.gallopCycle * wGallop * (0.5 + 0.5 * Math.sin(TAU * (cycle - 0.3)));
    this.neck.rotation.x = THREE.MathUtils.clamp(
      -(NECK.baseReach + this.speedLag * NECK.speedReach + move * reachCycle) +
      inertia * NECK.inertia + Math.sin(t * 1.1) * 0.02,
      NECK.min, NECK.max
    );
    this.head.rotation.y = idleLook + s.turn * 0.12 * speed01;
    this.head.rotation.x = this.speedLag * 0.1 - inertia * 0.3 +
      NECK.headNod * wGallop * move * Math.sin(TAU * (cycle - 0.55)) +
      Math.sin(t * 0.9) * 0.03;

    /* ---- 耳：twitch + 疾驰贴后 ---- */
    this.earTwitchT -= dt;
    if (this.earTwitchT <= 0) {
      this.earTwitchT = 2.5 + Math.random() * 4;
      const ear = this.ears[Math.floor(Math.random() * this.ears.length)];
      ear.rotation.x = EAR.twitchTo;
    }
    const pin = EAR.pinBase + speed01 * EAR.pinSpeed;
    for (const ear of this.ears) ear.rotation.x += (pin - ear.rotation.x) * Math.min(1, dt * EAR.recover);

    /* ---- 鬃刺：风压后仰 + 高频轻颤 ---- */
    for (let i = 0; i < this.mane.length; i++) {
      const spike = this.mane[i];
      spike.rotation.x = -0.5 - speed01 * MANE.pressBack + Math.sin(t * MANE.trembleHz + i * 1.9) * MANE.tremble * speed01;
      spike.rotation.z = Math.sin(t * MANE.trembleHz * 0.83 + i * 2.3) * MANE.tremble * 0.7 * speed01;
    }

    /* ---- 尾：三段波动传递 + 速度拖尾扬起 + 转弯外甩 ---- */
    for (let i = 0; i < this.tail.length; i++) {
      const seg = this.tail[i];
      const wavePh = TAU * (cycle - i * TAIL.waveLag) + t * TAIL.idleSway * TAU * (1 - speed01) * 0.2;
      seg.rotation.x = TAIL.baseLift + speed01 * TAIL.speedLift +
        TAIL.waveAmp * (0.3 + 0.7 * speed01) * Math.sin(wavePh) +
        TAIL.flutter * speed01 * Math.sin(t * TAIL.flutterHz - i * 1.2);
      seg.rotation.z = Math.sin(t * 2.1 - i * 1.1) * 0.08 + s.turn * TAIL.turnDrag * (0.4 + 0.3 * i) * speed01;
    }

    /* ---- 骑士：腰部垂直/俯仰双向缓冲，被动跟随马背 ---- */
    const bobPitch = this.bob.rotation.x;
    const pitchTarget = RIDER.leanBase + this.speedLag * RIDER.leanSpeed - bobPitch * RIDER.counterPitch;
    this.riderPitch += (pitchTarget - this.riderPitch) * Math.min(1, dt * RIDER.lagPitchRate);
    this.knightTorso.rotation.x = this.riderPitch + Math.sin(t * 2.1) * 0.015;
    this.riderYLag += (bounce - this.riderYLag) * Math.min(1, dt * RIDER.lagYRate);
    const drop = THREE.MathUtils.clamp((this.riderYLag - bounce) * RIDER.cushionY, -RIDER.maxDrop, RIDER.maxDrop);
    this.knightG.position.y = 2.2 + drop;
    this.knightHead.rotation.y = idleLook * 0.7 + s.turn * -0.25 * speed01;
    this.knightHead.rotation.x = -speed01 * 0.08 - bobPitch * RIDER.headCounter;
    // 双臂随步幅小幅牵拉
    const rein = move * (wTrot * Math.sin(TAU * cycle * 2) + wGallop * Math.sin(TAU * (cycle - 0.4))) * RIDER.armRein;
    this.armL.rotation.x = -0.55 + rein;
    this.armR.rotation.x = -0.55 - rein;

    /* ---- 能量核脉冲 + 拾取闪光衰减 ---- */
    this.coreFlash = Math.max(0, this.coreFlash - dt * 2.2);
    const pulse = 0.5 + 0.5 * Math.sin(t * 3.2);
    this.coreMats[0].emissiveIntensity = 1.7 + pulse * 0.5 + this.coreFlash * 1.6; // cyan
    this.coreMats[1].emissiveIntensity = 1.5 + pulse * 0.5 + this.coreFlash * 1.6; // purple

    /* ---- 缰绳跟随手/衔环 ---- */
    this.setReinBetween(this.reinL, this.handAnchorL, this.bitAnchorL);
    this.setReinBetween(this.reinR, this.handAnchorR, this.bitAnchorR);
  }
}
