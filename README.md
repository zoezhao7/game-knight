# 苍蓝骑士 · 古树之心（Azure Knight · Heart of the Ancient Tree）

以玩家手绘草稿为角色蓝本、基于 **Three.js + TypeScript** 构建的白昼魔法森林骑乘游戏。
驾驭机械战马「银霆」穿行森林，收集能量晶簇、点亮三座祭坛、净化腐蚀，重燃古树之心。

![角色草稿](docs/screenshots/character-draft-original.png)

## 运行

```bash
npm install        # 安装依赖
npm run dev        # 开发模式（热更新）
npm run build      # 产物构建 → dist/
npm run preview    # 本地预览构建产物
npm run qa         # 类型检查 + 静态质量检测
npm run qa:runtime # 运行时冒烟测试（真实 Chromium，含截图与性能预算校验）
```

浏览器打开后点击「出发」即可游玩；URL 加 `?auto=1` 进入自动巡游演示模式。

## 操作

| 按键 | 功能 |
| --- | --- |
| W / ↑ | 策马前行（S 勒马倒退） |
| A / D | 转向（高速时转向能力下降） |
| Shift | 全力奔驰（消耗耐力，力竭后需恢复） |
| Space | 跳跃 |
| E（长按） | 互动：祭坛充能 / 净化腐蚀 / 重燃树心 |

## 工程结构（Unity 移植概念对照）

```
├── public/assets/            # 资源素材（角色草稿等）
├── src/
│   ├── config/balance.ts     # 全部数值配置（≈ ScriptableObject）
│   ├── core/                 # 引擎层：主循环 / 输入 / 音效 / 性能分级 / 自动巡游
│   ├── materials/            # 材质库（≈ .mat 资源，共享注册）
│   ├── world/                # Terrain（地形）/ Sky（光照）/ prefabs（预制体）
│   │                         # Forest（散布）/ Landmarks（地标）/ Particles（粒子）
│   ├── character/            # KnightRig（角色骨骼）/ 控制器 / 跟随相机
│   ├── gameplay/             # QuestSystem（任务链与交互）
│   └── ui/                   # HUD / 开始·结算界面 / 样式
├── scripts/
│   ├── qa-check.mjs          # 静态质量检测（产物/资源/预制体/文档/源码卫生）
│   └── runtime-smoke.mjs     # 运行时冒烟（无头 Chromium 真实加载）
└── docs/                     # 角色设计 / 玩法目标 / 渲染故障 / 性能指标 / 截图素材
```

## 部署（GitHub + Cloudflare Pages）

纯静态站点，无服务端依赖，`npm run build` 产物 `dist/` 直接托管。

**英文名称**：Azure Knight · Heart of the Ancient Tree（仓库名建议 `azure-knight`）

**上传 GitHub**：

```bash
git init
git add .
git commit -m "Azure Knight: Heart of the Ancient Tree"
git remote add origin https://github.com/<你的用户名>/azure-knight.git
git push -u origin main
```

**Cloudflare Pages**：

1. Dashboard → Workers & Pages → Create → Pages → **Connect to Git**，选择 `azure-knight` 仓库
2. 构建配置：Framework preset 选 **Vite**（或手动填写）
   - Build command：`npm run build`
   - Build output directory：`dist`
3. Deploy 后访问 `https://azure-knight.pages.dev`

说明：`vite.config.ts` 已配置 `base: './'`（子路径部署兼容）；`public/_headers`
会被拷入产物，哈希资源永久缓存、HTML 不缓存，发版即时生效。此后每次
`git push` 到 main 分支，Pages 会自动重新构建发布。

## 技术要点

- **角色**：草稿 → 程序化低模骨骼（30+ 部件），奔驰步态 / 怠速呼吸 / 转弯侧倾 /
  跳跃收腿全程序驱动，零外部模型与动画资源。详见 [docs/角色设计.md](docs/角色设计.md)。
- **世界**：确定性种子程序化地形与森林散布（每次运行完全一致），InstancedMesh
  批量实例化，全场景 ~130 drawcalls / ~180k 三角形。
- **性能**：三档画质 + FPS 自动降档，预算与实测见 [docs/性能指标.md](docs/性能指标.md)。
- **质量**：`npm run qa` 静态检测 + `npm run qa:runtime` 真实浏览器冒烟，
  移植期渲染故障与修复记录见 [docs/已知渲染故障.md](docs/已知渲染故障.md)。
