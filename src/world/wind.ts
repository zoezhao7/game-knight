import * as THREE from 'three';

/**
 * 植被风场 —— 共享风参数 + 顶点级风摆 shader 注入工具。
 *
 * 设计要点：
 *  1. 全部风摆材质共享同一组「时间 / 风向 / 阵风」uniform（单点驱动，同一场风）；
 *  2. 位移在 instanceMatrix 变换之后叠加（InstancedMesh 根节点无变换，即世界空间），
 *     以实例原点（instanceMatrix 平移列）作相位种子，保证每棵树/每簇草相位错开，
 *     避免全场同步摇摆的假象；
 *  3. 振幅按顶点在预制体局部空间的高度加权（底部权重 0 → 树干/草茎根部固定不动），
 *     振幅再乘实例缩放，大个子树摆幅自然更大；
 *  4. 阵风感 = 两个不同频率正弦相乘的包络；主摇摆 = 基频 + 半幅二倍频叠加；
 *  5. castShadow 的树冠配发注入了同一位移的 customDepthMaterial，阴影同步摆动不穿帮；
 *  6. 只做字符串级 chunk 替换，不触碰材质 defines —— flatShading / vertexColors 等
 *     原有编译开关全部保留；风参数走 uniform 而非字面量，同类材质可共享编译程序。
 */

/** 单类植被的风摆形态参数。 */
export interface WindShape {
  /** 主摇摆振幅（米，作用于高度权重 1 的顶点，再乘阵风包络与实例缩放） */
  amplitude: number;
  /** 高频颤动振幅（米，叶面/草叶细节） */
  flutter: number;
  /** 高频颤动角频率（rad/s） */
  flutterFreq: number;
  /** 主摇摆基频（rad/s） */
  freqA: number;
  /** 主摇摆二倍频（rad/s，半幅叠加） */
  freqB: number;
  /** 高度权重起点（预制体局部 y，低于此值完全不动） */
  baseY: number;
  /** 高度权重行程（baseY + rangeY 处权重达 1） */
  rangeY: number;
  /** 高度权重幂次（>1 时低段更稳、顶端摆动集中） */
  heightPow: number;
}

/**
 * 可调风参数（频率 rad/s，振幅米）。预制体局部高度约定：
 *  松树冠 1.4~6.6 / 阔叶冠 1.4~6.0 / 草叶 0~0.55 / 蘑菇茎 0~0.9+帽 1.35 / 花茎 0~0.7+球 0.94。
 */
export const WIND = {
  /** 全局风速倍率（时间缩放） */
  speed: 1.0,
  /** 主风向（XZ 平面，运行时归一化） */
  direction: { x: 0.85, z: 0.5 },
  /** 阵风包络：sin(t·freqA)·sin(t·freqB) 相乘形成一阵一阵的脉冲感，输出区间 [min, min+amp] */
  gust: { freqA: 0.21, freqB: 0.47, min: 0.45, amp: 0.55 },
  /** 树冠：低频慢摇，底部固定 */
  canopy: { amplitude: 0.13, flutter: 0.028, flutterFreq: 2.9, freqA: 0.9, freqB: 2.1, baseY: 1.2, rangeY: 5.2, heightPow: 1.35 } as WindShape,
  /** 草丛：高频轻颤 */
  grass: { amplitude: 0.045, flutter: 0.03, flutterFreq: 7.5, freqA: 2.6, freqB: 4.9, baseY: 0.04, rangeY: 0.4, heightPow: 1.2 } as WindShape,
  /** 荧光花/蘑菇：极轻微摆动（茎与荧光件同参数，保证帽随茎动） */
  flora: { amplitude: 0.022, flutter: 0.01, flutterFreq: 4.0, freqA: 1.5, freqB: 3.1, baseY: 0.05, rangeY: 0.7, heightPow: 1.3 } as WindShape
} as const;

/* ---------------- 共享 uniform（全场景同一场风） ---------------- */

const dir = new THREE.Vector2(WIND.direction.x, WIND.direction.z).normalize();
const windTime: THREE.IUniform<number> = { value: 0 };
const windDir: THREE.IUniform<THREE.Vector2> = { value: dir };
const windGust: THREE.IUniform<THREE.Vector4> = {
  value: new THREE.Vector4(WIND.gust.freqA, WIND.gust.freqB, WIND.gust.min, WIND.gust.amp)
};

/**
 * 把风钟挂到渲染对象上：每次渲染（含阴影 pass、composer 多 pass）前把时间
 * 对齐到同一墙钟，天然幂等，无需侵入 Game 主循环；QA 的 step() 钩子渲染时同样生效。
 */
export function attachWindClock(obj: THREE.Object3D): void {
  obj.onBeforeRender = () => {
    windTime.value = performance.now() * 0.001 * WIND.speed;
  };
}

/* ---------------- shader 注入 ---------------- */

const WIND_VERTEX_PARS = /* glsl */ `
uniform float uWindTime;
uniform vec2 uWindDir;
uniform vec4 uWindGust;   // x: 阵风频率A  y: 阵风频率B  z: 包络下限  w: 包络幅度
uniform vec4 uWindShapeA; // x: 主振幅  y: 颤动振幅  z: 颤动频率  w: 高度权重幂
uniform vec4 uWindShapeB; // x: 高度起点  y: 高度行程  z: 基频  w: 二倍频
`;

/** 与 r166 project_vertex chunk 等价 + 风摆位移（USE_BATCHING 分支保留）。 */
const WIND_PROJECT_VERTEX = /* glsl */ `
vec4 mvPosition = vec4( transformed, 1.0 );

#ifdef USE_BATCHING

	mvPosition = batchingMatrix * mvPosition;

#endif

#ifdef USE_INSTANCING

	mvPosition = instanceMatrix * mvPosition;

#endif

	// ---- 植被风摆（实例空间位移；InstancedMesh 根节点无变换即世界空间）----
	{
		#ifdef USE_INSTANCING
			vec3 windOrigin = ( modelMatrix * instanceMatrix[ 3 ] ).xyz;
			float windInstScale = length( instanceMatrix[ 0 ].xyz );
		#else
			vec3 windOrigin = modelMatrix[ 3 ].xyz;
			float windInstScale = 1.0;
		#endif
		// 相位种子：实例世界坐标 → 每棵树/每簇草相位错开
		float windPhase = dot( windOrigin.xz, vec2( 0.371, 0.429 ) );
		// 高度权重：预制体局部 y，底部锁死、顶端权重 1
		float windH = pow( clamp( ( position.y - uWindShapeB.x ) / uWindShapeB.y, 0.0, 1.0 ), uWindShapeA.w );
		// 阵风包络：两个不同频率正弦相乘的脉冲
		float windGustEnv = uWindGust.z + uWindGust.w * ( 0.5 + 0.5
			* sin( uWindTime * uWindGust.x + windPhase * 0.63 )
			* sin( uWindTime * uWindGust.y + windPhase ) );
		// 主摇摆：基频 + 半幅二倍频，避免机械正弦感
		float windSway = sin( uWindTime * uWindShapeB.z + windPhase )
			+ 0.5 * sin( uWindTime * uWindShapeB.w + windPhase * 1.7 );
		float windAmp = uWindShapeA.x * windH * windGustEnv * windInstScale;
		// 高频颤动：按逐顶点世界坐标起伏的叶面细节（连续函数，不撕裂）
		vec4 windWorldPos = modelMatrix * mvPosition;
		float windFlutter = sin( uWindTime * uWindShapeA.z
			+ dot( windWorldPos.xz, vec2( 1.63, 1.29 ) ) + position.x * 2.1 ) * uWindShapeA.y * windH;
		vec2 windDisp = uWindDir * ( windSway * windAmp ) + vec2( -uWindDir.y, uWindDir.x ) * windFlutter;
		// 侧摆伴随轻微下沉，模拟绕根部摆动的弧线
		mvPosition.xyz += vec3( windDisp.x, - abs( windSway ) * windAmp * 0.22, windDisp.y );
	}

mvPosition = modelViewMatrix * mvPosition;

gl_Position = projectionMatrix * mvPosition;
`;

/**
 * 为材质注入顶点级风摆（Standard/Basic/Depth 通用）。
 * 每类形态一套 closure，但生成的 GLSL 完全一致（参数走 uniform），
 * 因此同类基础材质共享同一个编译程序，不增加编译/切换开销。
 * 返回原材质便于链式构造；材质 userData.windSway 置位供网格侧识别。
 */
export function applyWindSway<T extends THREE.Material>(mat: T, shape: WindShape): T {
  const shapeA = new THREE.Vector4(shape.amplitude, shape.flutter, shape.flutterFreq, shape.heightPow);
  const shapeB = new THREE.Vector4(shape.baseY, shape.rangeY, shape.freqA, shape.freqB);
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uWindTime = windTime;
    shader.uniforms.uWindDir = windDir;
    shader.uniforms.uWindGust = windGust;
    shader.uniforms.uWindShapeA = { value: shapeA };
    shader.uniforms.uWindShapeB = { value: shapeB };
    shader.vertexShader = WIND_VERTEX_PARS + shader.vertexShader.replace('#include <project_vertex>', WIND_PROJECT_VERTEX);
  };
  mat.userData.windSway = true;
  return mat;
}

/**
 * 生成与阴影管线一致的深度材质（RGBADepthPacking），并注入同形态风摆位移。
 * 赋给 castShadow 植被的 InstancedMesh.customDepthMaterial，树冠阴影随本体同步摆动。
 */
export function makeWindDepthMaterial(shape: WindShape): THREE.MeshDepthMaterial {
  return applyWindSway(new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking }), shape);
}
