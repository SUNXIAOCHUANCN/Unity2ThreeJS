# Unity2ThreeJS

把 **Unity 工程**（或任意整场景 **GLB**）转换成 **Three.js** 可直接加载的场景包：输出
`scene.json` + 单位归一化（米 / base-center）的模型库，相同有效内容自动去重只存一份。

技术栈：Node.js（HTTP 服务 + 场景拆分，glTF-Transform 处理几何与材质）· Unity C#（零第三方
依赖的 GLB 导出器，含左手系→右手系、法线、贴图转换）· Three.js（产物消费端）。
毕业设计 3D-Layout 场景库的配套工具。

输入一个 **Unity 工程路径**（或任意整场景 **GLB**），输出可直接被 [3D-Layout](../3D-Layout) 加载的：

```
Gscene/<场景名>/               ← 场景输出（对应 3D-Layout 的 scenes/）
├─ scene.json                  meta / environment / assets[] / cameras[]
└─ threejs/view.json           cameraId / grid

Gobject/<物体>/                ← 物体输出（对应 3D-Layout 的 assets/models/）
├─ model.glb                   pivot 已归一到 base-center、单位=米
└─ meta.json                   id/name/dimensions/source/normalized
```

**相同有效内容只存一份**：场景里摆 N 个实例 = 一个物体文件夹 + scene.json 里 N 条 `assets[]`
记录指向同一 `ref: "models/<物体>"`。Unity 按 prefab 源 GUID/子对象与有效内容签名分组，
子节点布局、材质/PropertyBlock 覆盖或可见性不同会生成不同定义；GLB 按子树内容签名去重。
根节点的摆放 TRS 不参与签名，后代局部 TRS 参与。剪切会生成烘焙几何变体。

当 Gscene 指向 `3D-Layout\scenes`、Gobject 指向 `3D-Layout\assets\models` 时，勾选
「重建索引」会在转换后自动运行 3D-Layout 的 `src/scripts/gen-manifest.mjs`
（重建 manifest.json 与 scenes/index.json），启动 3D-Layout 即可直接加载新场景。

## 快速开始

```bash
npm install
cp config.example.json config.json   # 可选，按本机路径修改；不建也能跑（走下节默认值）
npm start          # http://127.0.0.1:8765
```

页面操作：
1. 选「Unity 工程」标签，填工程路径 → **扫描场景** → 下拉选择 `.unity`；
   （或选「GLB 文件」直接转 Blender 等导出的整场景 GLB）
2. 填 Gscene / Gobject 输出路径；
3. **开始转换**，右侧日志实时显示进度，完成后展示物体/实例/警告汇总。

Unity 模式要求本机装有 Unity 编辑器（自动在 Hub 目录探测，可在 `config.json` 指定）。
首次对某工程转换时 Unity batchmode 需导入工程，可能耗时数分钟。

## 工作原理

```
浏览器 UI ──POST /api/convert──▶ Node 服务（后台 job + SSE 日志）
                                   │
   Unity 工程 ──注入 C#/Shader──▶ Unity.exe -batchmode 导出
   （Assets/Editor/，幂等）          │ scene.glb + sidecar.json（prefab GUID↔节点）
                                   ▼
                            核心拆分器 split.js
   1. gltf-transform dedup()：合并等价 mesh/材质（未链接复制也能去重）
   2. 模型根识别：prefab 实例（任意深度，extras.u2tModel=内容key）；非 prefab 子树 ≤32 网格
      整体为一个物体（复合道具保持完整），容器壳下钻；通用 GLB 路径按子树签名
   3. 每模型：提取子树 → 归一化（米 + base-center）→ model.glb + meta.json
   4. 移除定义根摆放；T = U·W·N⁻¹（U=单位换算，W=完整世界矩阵，N=归一化）
      非 TRS 世界变换（剪切/零缩放）先烘焙几何；负缩放保持镜像
   5. 相机/太阳光 → scene.json；点/聚光、未激活对象 → 警告
                                   ▼
                       Gscene/<场景>/ + Gobject/<物体>/（幂等：内容一致则复用）
```

Unity 侧导出器（`unity/Exporter.cs`）**零第三方依赖**：自己写 GLB 二进制（网格/贴图/
PBR 材质/相机/灯光）、左手系→右手系转换（位置 z 取反 + 四元数 (-x,-y,z,w) + 绕序翻转，
该镜像恰好保持相机视图不变）、贴图经 RenderTexture 读回 PNG。
`unity/DecodeNormal.shader` 使用 Unity 的平台法线解包函数，随 C# 一起自动注入；
UV V 翻转与法线 Y、切线坐标共同转换，Node 拆分时保留材质/贴图扩展。

## config.json

仓库只提供 `config.example.json`；实际使用的 `config.json` 含本机路径，已加入 `.gitignore`。
首次运行前复制一份并按需修改（全部字段可省略，缺省时按内置默认值运行）：

```bash
cp config.example.json config.json
```

```json
{
  "port": 8765,
  "unityHubPaths": ["C:/Program Files/Unity/Hub/Editor"],
  "unityExe": null,
  "blenderExe": null,
  "timeoutMinutes": 15
}
```

| 字段 | 作用 |
|---|---|
| `port` | HTTP 端口，默认 8765；环境变量 `PORT` 优先 |
| `unityHubPaths` | Unity Hub 的 Editor 根目录（其下应是 `<版本>/Editor/Unity.exe`）；未配置时自动探测常见安装位置 |
| `unityExe` | 直接指定 `Unity.exe`，命中时优先于目录探测；测试也可用环境变量 `U2T_UNITY_EXE` |
| `blenderExe` | 预留字段，当前版本未读取 |
| `timeoutMinutes` | 预留字段，当前版本未读取 |

## 测试

```bash
npm test             # 数学/拆分回归 + Blender 端到端 + HTTP 冒烟
npm run test:fidelity # 无需 Unity/Blender 的快速回归
npm run test:unity    # 独立临时 Unity 工程：编译、导出、拆分、材质/像素/世界坐标/重复导出
```

测试各自创建独立临时目录，不再清空 `test/tmp`。Unity 测试不会打开业务 Unity 工程；
可通过环境变量 `U2T_UNITY_EXE` 指定编辑器。测试产物和日志保留在终端输出的位置。

2026-10-15 的转换器修复说明和实际验证结果见
[变更与测试说明](docs/2026-10-15-converter-fixes.md)。

## 支持范围与已知限制

- 材质：Standard metallic 工作流、URP Lit metallic 工作流保留基础颜色、金属度、
  光滑度到粗糙度的映射、法线强度；支持 metallic/gloss 通道重打包、albedo alpha 光滑度、
  occlusion、emission，以及基础 Unlit。URP Simple Lit/specular 工作流、自定义 Shader、
  Shader Graph 等降级到基础 PBR 并输出警告，不保证着色等价。
- 当前自动 Unity 集成测试覆盖 Built-in Standard；URP 的实际工程效果仍需用相应场景验收。
- **UV 翻转**：Unity 的 UV v=0 在图像底部、glTF 在顶部，导出时在 C# 侧对 mesh.uv 做
  v=1-v 翻转（对"UV 指向渐变调色板 LUT"的低包是生死线——不翻转叶子会采到调色板里
  完全不相干的色格）。**翻转只在 C# 侧做一次**，Node 侧拆分器不要再翻（双重翻转=没翻）。
- **alphaMode**：按 Unity 渲染队列写入——≥2450 为 MASK（镂空树叶/栏杆），≥3000 为
  BLEND；否则 OPAQUE。不写会被查看器当不透明渲染，镂空贴图的白色透明像素变白片。
- **不再强制哑光**：保留支持材质的实际 metallic/smoothness。Unity 与查看器的环境反射、
  光照和色调映射仍可能不同；本次没有修改 3D-Layout 的渲染代码。
- 贴图：保留 UV0/UV1、切线、过滤/寻址模式；通过 `KHR_texture_transform` 保存公共主贴图
  的缩放/偏移。自定义 Shader 的独立 UV 运算、程序纹理和复杂混合不等价转换。
- 蒙皮网格按静止姿势烘焙为普通网格；动画不导出。
- 点光/聚光不导出（view.json 暂无对应字段）；场景级特效（粒子/后处理/lightmap）忽略。
- 非 prefab 物体按「mesh+材质+结构+后代变换」内容签名去重（未链接复制也能去重）；非 prefab 的
  大型复合体（子树 >32 个网格，如手搭的城堡）会被下钻拆成多个物体——想保持整体请做成 prefab。
- prefab 嵌套按遍历遇到的外层 prefab 归属处理；有效材质、子节点 TRS、可见性和支持属性的
  PropertyBlock 覆盖参与去重。跨 Unity 进程使用稳定内容签名，重复导出可复用。
- 剪切/零缩放：Unity 精确世界矩阵保存到 sidecar 配套 GLB 的 extras，Node 自动烘焙进静态
  几何。零缩放退化几何会移除不可定义的法线/切线；通用 GLB 中含蒙皮/形变的剪切模型会
  明确报错，需先导出静态快照。
- 更新转换器后需重启 Node 服务，从 Unity 工程模式完整重导出。旧 GLB 已丢失的材质参数、
  剪切和实例覆盖无法仅靠重拆分恢复。模型内容改变时生成新目录，并保留旧模型供旧场景引用。
- 依赖：Node ≥18、本机 Unity 编辑器（仅 Unity 模式）。

## 许可证

[MIT](LICENSE) © 2026 SUNXIAOCHUANCN
