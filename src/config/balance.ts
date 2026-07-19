/**
 * 全局数值配置 —— 所有玩法/世界/性能数值集中在此，便于调参与 QA 核对。
 * 对应移植工程中的 GameBalance ScriptableObject。
 */

export const WORLD = {
  size: 420,                 // 地形边长（米）
  segments: 200,             // 地形网格分段
  playableRadius: 185,       // 可玩半径，之外为雾中山脊
  clearingRadius: 34,        // 森林中心古树空地半径
  spawnPoint: { x: 0, z: 152 }, // 出生点（南侧林道入口）
  fogNear: 95,
  fogFar: 270,
  skyColor: 0x8fc7ff,
  horizonColor: 0xd8ecdf,
  fogColor: 0xc4dcd2
} as const;

export const PALETTE = {
  // 角色（严格取自草稿的配色标记）
  armorPearl: 0xe9edf4,      // 珍珠白装甲
  armorShade: 0xb9c2d0,
  jointDark: 0x2b303b,       // 深色机械关节
  visorCyan: 0x35e0ff,       // 青色目镜 / 马眼
  corePurple: 0xb26bff,      // 紫色能量核
  // 森林
  grassLow: 0x57a854,
  grassHigh: 0x8fd06a,
  dirt: 0xc9b184,
  trunk: 0x6b4a33,
  pine: 0x3e7d46,
  broadleaf: 0x5cab52,
  mushroomStem: 0xe8e0c8,
  mushroomCap: 0x7f6cff,
  flowerGlow: 0xffd76a,
  crystal: 0x9f7bff,
  shrineStone: 0x9aa7b8,
  corruption: 0x3a1f4d,
  corruptionVein: 0xd23fd8
} as const;

export const KNIGHT = {
  walkSpeed: 7.5,
  gallopSpeed: 15.5,
  accel: 14,
  brakeAccel: 22,
  turnRate: 2.4,             // rad/s（低速）
  turnRateAtSpeed: 1.15,     // rad/s（全速）
  jumpVelocity: 7.2,
  gravity: 20,
  staminaMax: 140,           // 耐力上限（100→140：玩家反馈冲刺续航不足）
  staminaDrain: 22,          // 冲刺每秒（保持不变）
  staminaRegen: 20,          // 非冲刺每秒（16→20）
  exhaustedAt: 0,            // 耐力耗尽强制走路
  staminaRecoverAt: 0.30,    // 力竭恢复阈值（占上限比例，0.35→0.30，≈42 点解除力竭；需 KnightController 引用此值生效）
  collideRadius: 1.1,        // 战马碰撞半径
  mountHeight: 2.05          // 骑手坐骨点高度（相对马背基准）
} as const;

export const CAMERA = {
  distance: 8.2,
  gallopDistance: 9.6,
  height: 3.4,
  lookAhead: 3.2,
  lookUp: 2.3,
  damping: 5.5,              // 位置平滑系数
  fov: 60,
  gallopFov: 69
} as const;

export const QUEST = {
  shardTotal: 14,            // 野外晶簇数量
  shardCostPerShrine: 3,     // 每座祭坛消耗
  shrineCount: 3,
  corruptionCount: 6,        // 腐蚀节点（支线）
  pickupRadius: 2.6,
  interactRadius: 4.2,
  channelShrine: 1.6,        // 祭坛充能读条秒数
  channelPurify: 2.2,        // 净化读条秒数
  channelHeart: 3.0          // 重燃古树之心读条秒数
} as const;

export const PERF = {
  fpsTarget: 55,
  autoDegradeBelow: 45,      // 连续低于此帧率自动降档
  degradeWindowSec: 4,
  pixelRatioCap: 2,
  // 三档画质
  tiers: {
    high: { pixelRatio: 2, shadowMap: 2048, pollen: 340, grass: 900, shadowRadius: 35 },
    medium: { pixelRatio: 1.5, shadowMap: 1024, pollen: 200, grass: 520, shadowRadius: 28 },
    low: { pixelRatio: 1, shadowMap: 512, pollen: 90, grass: 240, shadowRadius: 22 }
  }
} as const;

export type QualityTier = keyof typeof PERF.tiers;

/**
 * 后处理管线（画面优化第一期）：Bloom 辉光 / 色彩分级 + 暗角 / FXAA。
 * 链序：RenderPass → UnrealBloom → OutputPass(ACES+sRGB) → Grading → FXAA。
 * r166 渲染到离屏 target 时不做色调映射，故 ACES 由 OutputPass 在 Bloom 之后执行，
 * 色彩分级与暗角工作在显示空间（ACES 之后、FXAA 之前）。
 */
export const POSTFX = {
  bloom: {
    // HDR 阈值路线：阈值 1.5，强日光下的白马/白甲（线性 luma≈1.2~1.5）
    // 落在阈值之下不被误捕；自发光件加大提亮（emissiveBoost 2.6），
    // 荧光件 HDR luma ≈ 2+ 仍稳定起晕
    threshold: 1.5,
    strength: 0.7,
    radius: 0.5,
    emissiveBoost: 2.6       // toneMapped:false 顶点色荧光件的 HDR 提亮倍率
  },
  grading: {
    split: 0.5,              // split-tone 混合幅度（克制，避免偏色失真）
    shadowTint: [0.96, 1.01, 1.07] as const,   // 阴影偏冷青（乘色）
    highlightTint: [1.06, 1.0, 0.93] as const, // 高光偏暖金（乘色）
    vignette: 0.3,           // 常驻柔和暗角强度
    vignetteStart: 0.55,     // 径向距离（0 中心 ~1.41 角落）暗角起点
    vignetteEnd: 1.5,        // 暗角衰减终点（平滑边缘）
    contrast: 0.32,          // S-curve 对比度拉回幅度（0 关闭 ~1 全曲线）
    saturation: 1.14         // 饱和度倍率（1 原样，>1 提饱和）
  },
  // 各画质档的后处理行为：bloom 开关/强度倍率 / 离屏 MSAA 采样数
  tiers: {
    high: { bloom: true, bloomScale: 1, msaaSamples: 4 },
    medium: { bloom: false, bloomScale: 0.5, msaaSamples: 4 }, // bloomScale 供开启减半时用，默认关闭
    low: { bloom: false, bloomScale: 0, msaaSamples: 0 }
  }
} as const;
