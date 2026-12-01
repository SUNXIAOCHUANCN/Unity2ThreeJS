# 转换器通用修复：变更与测试说明

日期：2026-10-15。此次只修改 Unity2ThreeJS 转换器代码、测试和文档；整体画面由用户重新转换后验收。

## 已实现的六项修改

| 项目 | 实现 |
|---|---|
| 非均匀缩放下的旋转错误 | 替换有问题的分解函数，按矩阵列正确提取缩放与旋转；使用双精度计算和八位小数输出 |
| 负缩放/镜像 | 根据行列式保留镜像；重组后与原矩阵一致，不要求负号一定落在原轴 |
| 层级与剪切 | 保留后代局部 TRS；Unity 导出精确世界矩阵；不能写成单组 TRS 的线性变换烘焙到独立静态几何，变换法线/切线并处理镜像绕序 |
| 去重与实例覆盖 | 只忽略根摆放，纳入后代 TRS、有效材质、PropertyBlock、激活状态、源子对象；内容签名不依赖跨进程 InstanceID |
| 材质参数 | 恢复 Standard/URP Lit metallic 工作流的金属度与光滑度，粗糙度初始映射为 1-smoothness；未知着色工作流明确告警降级 |
| 贴图、法线、UV | 保存法线强度、Unity 平台法线解包、V 翻转对应的法线 Y/切线转换；保留 UV1、主 UV 缩放/偏移、过滤和寻址；转换 metallic/roughness 通道与 albedo alpha 光滑度 |

同时修复了拆分时异步 transform 未等待、材质扩展未注册导致丢失、非米单位补偿以及历史同名后缀模型可能被覆盖的问题。测试目录改为每次独立创建，保留原有 `test/tmp`。

没有添加场景名称、地块名称、材质名称或固定坐标的专用修复规则。

## 主要文件

- `src/util/mat.js`：双精度数学、带符号 TRS 分解、完整世界矩阵读取。
- `src/pipeline/glb.js`：后代变换签名、扩展注册、异步子树提取、剪切烘焙。
- `src/pipeline/split.js`：规范模型坐标、单位补偿、剪切变体、实例世界包围盒、资源安全复用。
- `unity/Exporter.cs`：完整矩阵、内容签名、覆盖、静态蒙皮快照、材质与贴图导出。
- `unity/DecodeNormal.shader`：使用 Unity 平台函数解包法线，随导出器自动注入。
- `src/pipeline/unityProject.js`：同步注入 C# 和 Shader。
- `test/fidelity.test.mjs`、`test/UnityFixture.cs`、`test/run-unity.mjs`：通用回归与独立 Unity 集成验证。
- `test/run-e2e.mjs`、`package.json`、`README.md`：测试隔离、测试入口和支持范围说明。

## 已完成的验证

### Node / Blender / HTTP

`npm test` 通过：

1. 200 组旋转、非均匀缩放及不同负缩放组合，分解后重组矩阵校验。
2. 欧拉角奇异点附近、无效矩阵、剪切和零缩放处理。
3. 根摆放不参与去重，子节点 TRS 不同不能误合并。
4. 带后代变换的模型提取、非米单位转换后的世界顶点坐标。
5. 精确世界矩阵的剪切、镜像和退化几何烘焙。
6. UV 变换、法线强度、Unlit 扩展经过拆分后仍保留。
7. 同名模型发生内容变化时不覆盖旧目录，后续重跑能复用新内容。
8. 原有 Blender 场景、pivot、模型去重、幂等重跑和 HTTP 全链路测试。

### 独立 Unity 工程

`npm run test:unity` 通过。使用 Unity 2022.3.62f3c1、临时新建 Built-in 测试工程：

- C# 与法线 Shader 编译、导出成功。
- 46 个实例逐一对照最终模型世界顶点，误差阈值为 `1e-4` Unity 单位。
- 覆盖普通变换、负缩放、父级非均匀缩放叠加旋转产生的剪切、零缩放。
- prefab 子节点位置、材质、PropertyBlock 覆盖分组正确；相同内容正常共享模型。
- 不同非 prefab 内部布局不误合并。
- 金属度 0.35、粗糙度约 0.092、法线强度 0.25 保留。
- 2×2 RGBA 色块逐像素保留，alpha 未被颜色变换污染。
- 法线解包、法线 Y 方向、UV 缩放/偏移、金属度/粗糙度通道重打包、Unlit 扩展断言通过。
- 两次独立启动 Unity 的同场景 GLB 字节完全相同，验证导出稳定性。

该次完整测试产物保留在：

`C:\Users\zaile\AppData\Local\Temp\u2t-unity-integration-srzE6g`

### 原岛屿 GLB 的隔离回归

仅使用此前保存的源 GLB 和 sidecar 重拆分，没有重新打开或更改业务 Unity 工程：

- 840 个实例完整保留，输出 47 个模型。
- `TerrainPatchBrown (25)` 的 XYZ 旋转恢复为约 `[-49.79615138, 60.19218561, 44.03811366]`。
- 临时输出：`C:\Users\zaile\AppData\Local\Temp\u2t-island-regression-YhyJgP`。

这项回归验证 Node 修复；旧 GLB 内已经丢失的材质参数、剪切和覆盖信息，需要从 Unity 完整重导出才能恢复。

## 用户整体测试步骤

1. 重启 Unity2ThreeJS Node 服务，使修改后的模块生效。
2. 使用“Unity 工程”模式，重新选择原始场景并转换。C# 与法线 Shader 会自动更新到目标工程的导出器目录。
3. 先使用独立输出目录保留新旧产物，或备份原场景输出。不要用旧 GLB 替代 Unity 完整导出测试。
4. 如输出到 3D-Layout 正式资源目录，勾选重建索引，并重新加载场景，确保浏览器实际加载新模型路径。
5. 检查地面与山体交界、镜像物体、材质颜色、海水、树叶镂空；同时查看转换告警。
6. 对多个不同场景重复检查，验证通用性。遇到问题时保留导出日志、sidecar 和源 GLB。

模型内容改变后允许生成带后缀的新目录，旧模型保留给旧场景引用，不能仅凭文件夹数量增加判断去重失败。

## 本轮边界

- ThreeJS 项目的光照、RoomEnvironment、曝光、色调映射、接收阴影等渲染代码未修改，所以最终画面仍可能存在渲染设置差异。
- URP 属性映射已实现，但本次自动 Unity 集成测试运行在 Built-in；URP 项目需另行整体验收。
- 自定义 Shader、Shader Graph、复杂 UV 程序、任意材质混合不保证等价，采用明确告警的基础材质降级。
- 标量 smoothness→roughness 映射并不意味着两引擎的 BRDF 完全一致。
- 蒙皮/BlendShape 在 Unity 中按导出时姿态烘焙，不导出动画。通用 GLB 模式的剪切烘焙仅支持静态网格，含蒙皮/形变会明确报错。
- 零缩放几何保留退化形状，移除不可定义的法线/切线，由查看器按剩余几何处理。

修改前文件已备份在：

`G:\GraduateDesign\Tests\unity2three-fidelity\before-converter-fixes-20261015`
