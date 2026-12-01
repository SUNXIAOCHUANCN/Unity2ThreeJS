// Unity2ThreeJS 导出器（免第三方依赖）
// 由 Node 端 Unity2ThreeJS 服务注入到目标工程 Assets/Editor/Unity2ThreeJS/ 下，
// 以 batchmode 运行：Unity.exe -batchmode -executeMethod Unity2ThreeExport.Run
//   --u2t-scene Assets/xx.unity --u2t-out <输出目录>
// 产物：scene.glb（整场景）+ sidecar.json（相机/灯/告警）
//
// GLB 结构约定（Node 端拆分器按此还原引用树）：
//   - 每个唯一物体按源子对象+有效内容/覆盖签名去重，导出一次「定义子树」，
//     根节点 extras = {u2tModel, u2tRoot, u2tName}，根 TRS=identity；
//   - 每实例的 extras.u2tWorldMatrix 保存精确世界矩阵（含剪切），TRS 仅为预览近似；
//   - 物体粒度：prefab 实例（任意深度）即物体；非 prefab 子树网格数 ≤ MaxDefMeshes 时
//     整体为一个物体（复合道具保持完整），超过则视为容器壳下钻到内部的独立物体；
//   - 坐标转换 Unity(左手Y-up +Z前) → glTF(右手Y-up)：位置/法线/方向取 (x,y,-z)，
//     四元数 (x,y,z,w) → (-x,-y,z,w)，三角形绕序 (a,b,c)→(a,c,b)。该镜像恰好保持相机视图不变。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Security.Cryptography;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

public static class Unity2ThreeExport
{
    // ---------- 参数入口 ----------
    public static void Run()
    {
        try
        {
            string scene = null, outDir = null;
            var args = Environment.GetCommandLineArgs();
            for (int i = 0; i < args.Length - 1; i++)
            {
                if (args[i] == "--u2t-scene") scene = args[i + 1];
                if (args[i] == "--u2t-out") outDir = args[i + 1];
            }
            if (string.IsNullOrEmpty(scene) || string.IsNullOrEmpty(outDir))
                throw new Exception("缺少 --u2t-scene / --u2t-out 参数");

            Directory.CreateDirectory(outDir);
            var opened = EditorSceneManager.OpenScene(scene, OpenSceneMode.Single);
            Log($"场景已打开：{scene}（根对象 {opened.rootCount} 个）");

            ExportCurrentScene(Path.GetFileNameWithoutExtension(scene), outDir);
            EditorApplication.Exit(0);
        }
        catch (Exception e)
        {
            Debug.LogError("[U2T] 导出失败：" + e);
            EditorApplication.Exit(1);
        }
    }

    private static void Log(string msg) => Debug.Log("[U2T] " + msg);

    // Also usable by isolated editor tests without reopening (and losing property blocks).
    public static void ExportCurrentScene(string name, string outDir)
    {
        Directory.CreateDirectory(outDir);
        var exporter = new Exporter();
        exporter.ExportAll(name);
        File.WriteAllBytes(Path.Combine(outDir, "scene.glb"), exporter.GlbBytes);
        File.WriteAllText(Path.Combine(outDir, "sidecar.json"), ToJson(exporter.Sidecar), new UTF8Encoding(false));
        Log($"导出完成：{exporter.ModelCount} 个模型（内容/覆盖去重后），{exporter.InstanceCount} 个实例，GLB {exporter.GlbBytes.Length / 1024} KB");
    }

    // ---------- 导出主体 ----------
    private class Exporter
    {
        // glTF 资源表
        private readonly List<byte> _bin = new List<byte>();
        private readonly List<object> _bufferViews = new List<object>();
        private readonly List<object> _accessors = new List<object>();
        private readonly List<object> _meshes = new List<object>();
        private readonly List<object> _materials = new List<object>();
        private readonly List<object> _textures = new List<object>();
        private readonly List<object> _images = new List<object>();
        private readonly List<object> _nodes = new List<object>();
        private readonly List<object> _warnings = new List<object>();

        private readonly Dictionary<int, int> _materialCache = new Dictionary<int, int>(); // instanceID -> index
        private readonly Dictionary<string, int> _meshCache = new Dictionary<string, int>(); // mesh+材质集 -> index
        private readonly Dictionary<string, int> _textureCache = new Dictionary<string, int>();
        private readonly List<object> _samplers = new List<object>();
        private readonly Dictionary<string, int> _samplerCache = new Dictionary<string, int>();
        private readonly HashSet<string> _extensionsUsed = new HashSet<string>();
        private readonly Dictionary<int, Material[]> _effectiveMaterials = new Dictionary<int, Material[]>();
        private readonly Dictionary<int, Mesh> _bakedMeshes = new Dictionary<int, Mesh>();
        private readonly List<UnityEngine.Object> _temporaryObjects = new List<UnityEngine.Object>();
        private readonly Dictionary<int, string> _meshSignatures = new Dictionary<int, string>();
        private readonly Dictionary<int, string> _materialSignatures = new Dictionary<int, string>();

        private readonly List<int> _sceneRootNodes = new List<int>();
        private readonly List<object> _camerasOut = new List<object>();
        private Dictionary<string, object> _sun = null;
        public int ModelCount { get; private set; }
        public int InstanceCount { get; private set; }

        public byte[] GlbBytes { get; private set; }
        public Dictionary<string, object> Sidecar { get; private set; }

        public void ExportAll(string sceneName)
        {
            var scene = EditorSceneManager.GetActiveScene();
            var modelKeys = new HashSet<string>();
            int skippedInactive = 0, skippedPointLights = 0;

            foreach (var root in scene.GetRootGameObjects())
            {
                if (!root.activeSelf) { skippedInactive++; continue; }
                VisitModelRoots(root.transform, modelKeys, ref skippedInactive);
            }

            CollectCamerasAndLights(ref skippedPointLights);
            if (skippedInactive > 0) _warnings.Add($"{skippedInactive} 个未激活的对象未导出");
            if (skippedPointLights > 0) _warnings.Add($"{skippedPointLights} 个点光/聚光未导出（目标格式暂不支持）");

            BuildGlb(sceneName);
            foreach (var obj in _temporaryObjects) UnityEngine.Object.DestroyImmediate(obj);
            _temporaryObjects.Clear();
            Sidecar = new Dictionary<string, object>
            {
                { "format", "unity2three" },
                { "sceneName", sceneName },
                { "sun", _sun },
                { "cameras", _camerasOut },
                { "warnings", _warnings },
            };
        }

        // 非 prefab 子树网格数 ≤ 此值时整体视为一个物体，超过则视为容器壳继续下钻
        private const int MaxDefMeshes = 32;

        // 模型根下钻：prefab 实例（任意深度）即物体；非 prefab 看子树网格数，
        // 少 → 整体一个物体（复合道具保持完整），多 → 容器壳，下钻到内部的独立物体
        private void VisitModelRoots(Transform t, HashSet<string> modelKeys, ref int skippedInactive)
        {
            var src = PrefabUtility.GetCorrespondingObjectFromSource(t.gameObject);
            if (src != null)
            {
                string path = AssetDatabase.GetAssetPath(src);
                string guid = string.IsNullOrEmpty(path) ? null : AssetDatabase.AssetPathToGUID(path);
                long localId;
                string sourceGuid;
                AssetDatabase.TryGetGUIDAndLocalFileIdentifier(src, out sourceGuid, out localId);
                // The source subobject and effective hierarchy distinguish prefab overrides.
                AddModel((string.IsNullOrEmpty(guid) ? "sig:" : "guid:" + guid + ":" + localId + ":") + ContentHash(SigString(t, true)), t, modelKeys, ref skippedInactive);
                return;
            }
            int meshes = CountSubtreeMeshes(t);
            if (meshes == 0) return; // 纯容器/相机/灯光，无几何（相机与太阳光由 sidecar 单独收集）
            if (meshes <= MaxDefMeshes) { AddModel(SigKey(t), t, modelKeys, ref skippedInactive); return; }
            foreach (Transform child in t)
            {
                if (!child.gameObject.activeSelf) { skippedInactive++; continue; }
                VisitModelRoots(child, modelKeys, ref skippedInactive);
            }
        }

        // 物体登记：同一 key 只导出一次定义子树，其余摆放均为实例节点（世界 TRS + key）
        private void AddModel(string key, Transform t, HashSet<string> modelKeys, ref int skippedInactive)
        {
            if (modelKeys.Add(key))
            {
                int skipDef = 0;
                _sceneRootNodes.Add(ExportDefNode(t, true, key, ref skipDef, CleanName(t.name)));
                skippedInactive += skipDef;
                ModelCount++;
            }
            _sceneRootNodes.Add(ExportInstanceNode(t.gameObject, key));
            InstanceCount++;
        }

        // 去掉 Unity 复制时的 " (13)" 后缀，物体名更干净（实例名保留原名不动）
        private static string CleanName(string name) => Regex.Replace(name, @"\s*\(\d+\)$", "");

        private static int CountSubtreeMeshes(Transform t)
        {
            int n = 0;
            var mf = t.GetComponent<MeshFilter>();
            var mr = t.GetComponent<MeshRenderer>();
            if (mf != null && mr != null && mf.sharedMesh != null && mr.enabled) n++;
            var smr = t.GetComponent<SkinnedMeshRenderer>();
            if (smr != null && smr.enabled && smr.sharedMesh != null) n++;
            foreach (Transform child in t) if (child.gameObject.activeSelf) n += CountSubtreeMeshes(child);
            return n;
        }

        // Only root placement is excluded; descendants and renderer overrides define content.
        private string SigKey(Transform t) => "sig:" + ContentHash(SigString(t, true));

        private string SigString(Transform t, bool isRoot = false)
        {
            string self = "-";
            var mf = t.GetComponent<MeshFilter>();
            var mr = t.GetComponent<MeshRenderer>();
            var smr = t.GetComponent<SkinnedMeshRenderer>();
            if (mf != null && mr != null && mf.sharedMesh != null && mr.enabled)
                self = "M" + MeshSignature(mf.sharedMesh) + "(" + MatIds(EffectiveMaterials(mr)) + ")";
            else if (smr != null && smr.enabled && smr.sharedMesh != null)
                self = "M" + MeshSignature(BakedMesh(smr)) + "(" + MatIds(EffectiveMaterials(smr)) + ")";
            if (!isRoot) self += ":" + ToJson(V3(t.localPosition)) + ToJson(Q(t.localRotation)) + ToJson(V3(t.localScale, false));
            var kids = new List<string>();
            foreach (Transform child in t) if (child.gameObject.activeSelf) kids.Add(SigString(child));
            kids.Sort(StringComparer.Ordinal);
            return self + "[" + string.Join(",", kids) + "]";
        }

        private static string ContentHash(string s)
        {
            using (var hash = SHA256.Create())
                return BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(s))).Replace("-", "").ToLowerInvariant();
        }

        private string MatIds(Material[] mats) => string.Join("|", mats.Select(m => m == null ? "0" : MaterialSignature(m)));

        private string MeshSignature(Mesh mesh)
        {
            int id = mesh.GetInstanceID();
            if (_meshSignatures.TryGetValue(id, out var result)) return result;
            using (var stream = new MemoryStream())
            using (var writer = new BinaryWriter(stream))
            {
                writer.Write(mesh.vertexCount);
                foreach (var v in mesh.vertices) { writer.Write(v.x); writer.Write(v.y); writer.Write(v.z); }
                writer.Write(mesh.normals.Length);
                foreach (var v in mesh.normals) { writer.Write(v.x); writer.Write(v.y); writer.Write(v.z); }
                writer.Write(mesh.tangents.Length);
                foreach (var v in mesh.tangents) { writer.Write(v.x); writer.Write(v.y); writer.Write(v.z); writer.Write(v.w); }
                writer.Write(mesh.uv.Length);
                foreach (var v in mesh.uv) { writer.Write(v.x); writer.Write(v.y); }
                writer.Write(mesh.uv2.Length);
                foreach (var v in mesh.uv2) { writer.Write(v.x); writer.Write(v.y); }
                writer.Write(mesh.subMeshCount);
                for (int sub = 0; sub < mesh.subMeshCount; sub++)
                {
                    writer.Write((int)mesh.GetTopology(sub));
                    var indices = mesh.GetIndices(sub);
                    writer.Write(indices.Length);
                    foreach (var index in indices) writer.Write(index);
                }
                writer.Flush();
                using (var hash = SHA256.Create()) result = BitConverter.ToString(hash.ComputeHash(stream.ToArray())).Replace("-", "");
            }
            _meshSignatures[id] = result;
            return result;
        }

        private string MaterialSignature(Material mat)
        {
            int id = mat.GetInstanceID();
            if (_materialSignatures.TryGetValue(id, out var signature)) return signature;
            var values = new List<object> { mat.shader.name, mat.renderQueue, mat.shaderKeywords.OrderBy(x => x).ToArray() };
            for (int i = 0; i < ShaderUtil.GetPropertyCount(mat.shader); i++)
            {
                string name = ShaderUtil.GetPropertyName(mat.shader, i);
                values.Add(name);
                switch (ShaderUtil.GetPropertyType(mat.shader, i))
                {
                    case ShaderUtil.ShaderPropertyType.Color:
                        var c = mat.GetColor(name); values.Add(new[] { c.r, c.g, c.b, c.a }); break;
                    case ShaderUtil.ShaderPropertyType.Vector:
                        var v = mat.GetVector(name); values.Add(new[] { v.x, v.y, v.z, v.w }); break;
                    case ShaderUtil.ShaderPropertyType.TexEnv:
                        var tex = mat.GetTexture(name);
                        if (tex != null && AssetDatabase.TryGetGUIDAndLocalFileIdentifier(tex, out string guid, out long localId)) values.Add(guid + ":" + localId);
                        else if (tex is Texture2D t)
                        {
                            var pixels = ReadPixels(t, true, false);
                            values.Add(ContentHash(Convert.ToBase64String(EncodePixels(pixels, t.width, t.height))));
                        }
                        else values.Add(tex == null ? "null" : tex.GetInstanceID().ToString());
                        var scale = mat.GetTextureScale(name); var offset = mat.GetTextureOffset(name);
                        values.Add(new[] { scale.x, scale.y, offset.x, offset.y }); break;
                    default: values.Add(mat.GetFloat(name)); break;
                }
            }
            signature = ContentHash(ToJson(values));
            _materialSignatures[id] = signature;
            return signature;
        }

        private Mesh BakedMesh(SkinnedMeshRenderer renderer)
        {
            int id = renderer.GetInstanceID();
            if (_bakedMeshes.TryGetValue(id, out var mesh)) return mesh;
            mesh = new Mesh { name = renderer.sharedMesh.name + "_pose" };
            renderer.BakeMesh(mesh); // current pose, renderer-local coordinates; no animation export
            _bakedMeshes[id] = mesh;
            _temporaryObjects.Add(mesh);
            return mesh;
        }

        private Material[] EffectiveMaterials(Renderer renderer)
        {
            int id = renderer.GetInstanceID();
            if (_effectiveMaterials.TryGetValue(id, out var result)) return result;
            result = renderer.sharedMaterials;
            var global = new MaterialPropertyBlock();
            renderer.GetPropertyBlock(global);
            for (int slot = 0; slot < result.Length; slot++)
            {
                var original = result[slot];
                if (original == null) continue;
                var local = new MaterialPropertyBlock();
                renderer.GetPropertyBlock(local, slot);
                // Unity uses the per-material block in preference to the renderer block.
                var block = local.isEmpty ? global : local;
                if (block.isEmpty) continue;
                var effective = new Material(original) { name = original.name };
                _temporaryObjects.Add(effective);
                var shader = original.shader;
                for (int prop = 0; prop < ShaderUtil.GetPropertyCount(shader); prop++)
                {
                    string name = ShaderUtil.GetPropertyName(shader, prop);
                    if (!block.HasProperty(name)) continue;
                    switch (ShaderUtil.GetPropertyType(shader, prop))
                    {
                        case ShaderUtil.ShaderPropertyType.Color: effective.SetColor(name, block.GetColor(name)); break;
                        case ShaderUtil.ShaderPropertyType.Vector: effective.SetVector(name, block.GetVector(name)); break;
                        case ShaderUtil.ShaderPropertyType.Float:
                        case ShaderUtil.ShaderPropertyType.Range: effective.SetFloat(name, block.GetFloat(name)); break;
                        case ShaderUtil.ShaderPropertyType.TexEnv: effective.SetTexture(name, block.GetTexture(name)); break;
                    }
                }
                // Texture ST uniforms need not be declared ShaderLab properties.
                foreach (string texName in effective.GetTexturePropertyNames())
                {
                    if (!block.HasProperty(texName + "_ST")) continue;
                    var st = block.GetVector(texName + "_ST");
                    effective.SetTextureScale(texName, new Vector2(st.x, st.y));
                    effective.SetTextureOffset(texName, new Vector2(st.z, st.w));
                }
                result[slot] = effective;
            }
            _effectiveMaterials[id] = result;
            return result;
        }

        // ---------- 节点 ----------
        private int ExportDefNode(Transform t, bool isRoot, string key, ref int skipped, string displayName = null)
        {
            var name = displayName ?? t.name;
            var node = new Dictionary<string, object> { { "name", name } };
            if (!isRoot)
            {
                node["translation"] = V3(t.localPosition);
                node["rotation"] = Q(t.localRotation);
                node["scale"] = V3(t.localScale, mirror: false);
            }
            node["extras"] = isRoot
                ? (object)new Dictionary<string, object> { { "u2tModel", key }, { "u2tRoot", true }, { "u2tName", name } }
                : new Dictionary<string, object>();

            var mf = t.GetComponent<MeshFilter>();
            var mr = t.GetComponent<MeshRenderer>();
            var smr = t.GetComponent<SkinnedMeshRenderer>();
            if (mf != null && mr != null && mf.sharedMesh != null && mr.enabled)
                node["mesh"] = ExportMesh(mf.sharedMesh, EffectiveMaterials(mr));
            else if (smr != null && smr.enabled && smr.sharedMesh != null)
                node["mesh"] = ExportMesh(BakedMesh(smr), EffectiveMaterials(smr));

            var children = new List<int>();
            foreach (Transform child in t)
            {
                if (!child.gameObject.activeSelf) { skipped++; continue; }
                children.Add(ExportDefNode(child, false, key, ref skipped));
            }
            if (children.Count > 0) node["children"] = children;
            _nodes.Add(node);
            return _nodes.Count - 1;
        }

        private int ExportInstanceNode(GameObject go, string key)
        {
            var tr = go.transform;
            var node = new Dictionary<string, object>
            {
                { "name", go.name },
                { "translation", V3(tr.position) },
                { "rotation", Q(tr.rotation) },
                { "scale", V3(tr.lossyScale, mirror: false) },
                { "extras", new Dictionary<string, object> { { "u2tModel", key }, { "u2tName", go.name }, { "u2tWorldMatrix", WorldMatrix(tr) } } },
            };
            _nodes.Add(node);
            return _nodes.Count - 1;
        }

        // ---------- 网格 ----------
        private int ExportMesh(Mesh mesh, Material[] mats)
        {
            string cacheKey = mesh.GetInstanceID() + ":" + string.Join(",", mats.Select(m => m == null ? 0 : m.GetInstanceID()));
            if (_meshCache.TryGetValue(cacheKey, out int cached)) return cached;

            var primitives = new List<object>();
            var verts = mesh.vertices;
            var normals = mesh.normals;
            var tangents = mesh.tangents;
            var uvs = mesh.uv;
            var uv2s = mesh.uv2;
            // Unity 的 UV v=0 在图像底部，glTF 的 v=0 在图像顶部——采样方向天然镜像。
            // 不翻转的话，UV 指向渐变调色板（LUT）的低包会整块换色（绿叶变红白蓝条纹）。
            // mesh.uv 返回的是数组副本，原地翻转不影响 Unity 侧资源。
            for (int i = 0; i < uvs.Length; i++) uvs[i].y = 1f - uvs[i].y;
            for (int i = 0; i < uv2s.Length; i++) uv2s[i].y = 1f - uv2s[i].y;
            int subCount = mesh.subMeshCount;
            for (int s = 0; s < subCount; s++)
            {
                var pos = new float[verts.Length * 3];
                var nrm = normals.Length == verts.Length ? new float[verts.Length * 3] : null;
                var uv = uvs.Length == verts.Length ? new float[verts.Length * 2] : null;
                var mn = new float[] { float.MaxValue, float.MaxValue, float.MaxValue };
                var mx = new float[] { float.MinValue, float.MinValue, float.MinValue };
                for (int i = 0; i < verts.Length; i++)
                {
                    var v = verts[i]; // NegZ 镜像
                    float x = v.x, y = v.y, z = -v.z;
                    pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z;
                    if (mn[0] > x) mn[0] = x; if (mn[1] > y) mn[1] = y; if (mn[2] > z) mn[2] = z;
                    if (mx[0] < x) mx[0] = x; if (mx[1] < y) mx[1] = y; if (mx[2] < z) mx[2] = z;
                    if (nrm != null) { var n = normals[i]; nrm[i * 3] = n.x; nrm[i * 3 + 1] = n.y; nrm[i * 3 + 2] = -n.z; }
                    if (uv != null) { uv[i * 2] = uvs[i].x; uv[i * 2 + 1] = uvs[i].y; }
                }
                int posAcc = AddAccessorF32(pos, 3, "VEC3", mn, mx);
                int nrmAcc = nrm != null ? AddAccessorF32(nrm, 3, "VEC3", null, null) : -1;
                int uvAcc = uv != null ? AddAccessorF32(uv, 2, "VEC2", null, null) : -1;

                if (mesh.GetTopology(s) != MeshTopology.Triangles)
                    throw new Exception("暂不支持非三角形 Unity 子网格: " + mesh.name);
                var tris = mesh.GetTriangles(s);
                var idx = new uint[tris.Length];
                for (int i = 0; i + 2 < tris.Length; i += 3)
                {
                    // 绕序翻转：a,b,c → a,c,b
                    idx[i] = (uint)tris[i];
                    idx[i + 1] = (uint)tris[i + 2];
                    idx[i + 2] = (uint)tris[i + 1];
                }
                int idxAcc = AddAccessorU32(idx);

                var prim = new Dictionary<string, object> { { "attributes", new Dictionary<string, object> { { "POSITION", posAcc } } } };
                if (nrmAcc >= 0) ((Dictionary<string, object>)prim["attributes"])["NORMAL"] = nrmAcc;
                if (uvAcc >= 0) ((Dictionary<string, object>)prim["attributes"])["TEXCOORD_0"] = uvAcc;
                if (uv2s.Length == verts.Length)
                {
                    var uv2 = new float[uv2s.Length * 2];
                    for (int i = 0; i < uv2s.Length; i++) { uv2[i * 2] = uv2s[i].x; uv2[i * 2 + 1] = uv2s[i].y; }
                    ((Dictionary<string, object>)prim["attributes"])["TEXCOORD_1"] = AddAccessorF32(uv2, 2, "VEC2", null, null);
                }
                if (tangents.Length == verts.Length)
                {
                    var tangent = new float[tangents.Length * 4];
                    for (int i = 0; i < tangents.Length; i++)
                    {
                        tangent[i * 4] = tangents[i].x;
                        tangent[i * 4 + 1] = tangents[i].y;
                        tangent[i * 4 + 2] = -tangents[i].z;
                        // Z reflection and UV V reflection cancel their handedness changes.
                        tangent[i * 4 + 3] = tangents[i].w;
                    }
                    ((Dictionary<string, object>)prim["attributes"])["TANGENT"] = AddAccessorF32(tangent, 4, "VEC4", null, null);
                }
                prim["indices"] = idxAcc;
                if (s < mats.Length && mats[s] != null) prim["material"] = ExportMaterial(mats[s]);
                primitives.Add(prim);
            }
            _meshes.Add(new Dictionary<string, object> { { "name", mesh.name }, { "primitives", primitives } });
            _meshCache[cacheKey] = _meshes.Count - 1;
            return _meshes.Count - 1;
        }

        // ---------- 材质 ----------
        private static float Float(Material m, string name, float fallback) => m.HasProperty(name) ? m.GetFloat(name) : fallback;
        private static Texture2D Texture(Material m, string name) => m.HasProperty(name) ? m.GetTexture(name) as Texture2D : null;

        private int ExportMaterial(Material mat)
        {
            int id = mat.GetInstanceID();
            if (_materialCache.TryGetValue(id, out int cached)) return cached;
            string shader = mat.shader != null ? mat.shader.name : "<missing>";
            bool standard = shader == "Standard";
            bool urp = shader == "Universal Render Pipeline/Lit" || shader == "Universal Render Pipeline/Simple Lit";
            bool pbrShader = standard || (urp && shader.EndsWith("/Lit") && Float(mat, "_WorkflowMode", 1) > 0.5f);
            bool unlit = shader.StartsWith("Unlit/") || shader == "Universal Render Pipeline/Unlit";
            if (!pbrShader && !unlit)
                _warnings.Add("材质 " + mat.name + " 的 Shader " + shader + " 降级为基础 PBR；不保证原始着色效果");
            string colorName = urp || shader == "Universal Render Pipeline/Unlit" ? "_BaseColor" : "_Color";
            string texName = urp || shader == "Universal Render Pipeline/Unlit" ? "_BaseMap" : "_MainTex";
            var color = mat.HasProperty(colorName) ? mat.GetColor(colorName) : Color.white;
            // glTF factors are linear. Unity color properties are authored as sRGB.
            var linearColor = color.linear;
            float metallic = pbrShader ? Float(mat, "_Metallic", 0) : 0;
            float smooth = pbrShader ? Float(mat, standard ? "_Glossiness" : "_Smoothness", 0.5f) : 0;
            var pbr = new Dictionary<string, object>
            {
                { "baseColorFactor", new[] { Mathf.Clamp01(linearColor.r), Mathf.Clamp01(linearColor.g), Mathf.Clamp01(linearColor.b), Mathf.Clamp01(color.a) } },
                { "metallicFactor", Mathf.Clamp01(metallic) },
                { "roughnessFactor", Mathf.Clamp01(1f - smooth) },
            };
            var main = Texture(mat, texName);
            if (main != null) pbr["baseColorTexture"] = TextureInfo(mat, texName, ExportTexture(main, false));
            var json = new Dictionary<string, object> { { "name", mat.name }, { "pbrMetallicRoughness", pbr } };
            if (unlit) {
                _extensionsUsed.Add("KHR_materials_unlit");
                json["extensions"] = new Dictionary<string, object> { { "KHR_materials_unlit", new Dictionary<string, object>() } };
            }
            var metalMap = Texture(mat, "_MetallicGlossMap");
            bool useMetalMap = pbrShader && metalMap != null && (mat.IsKeywordEnabled("_METALLICGLOSSMAP") || mat.IsKeywordEnabled("_METALLICSPECGLOSSMAP"));
            bool smoothFromAlbedo = pbrShader && Float(mat, "_SmoothnessTextureChannel", 0) > 0.5f && main != null;
            if (useMetalMap || smoothFromAlbedo)
            {
                float scale = standard ? Float(mat, "_GlossMapScale", 1) : smooth;
                int packed = ExportMetalRough(useMetalMap ? metalMap : null, smoothFromAlbedo ? main : null, scale, metallic);
                pbr["metallicRoughnessTexture"] = TextureInfo(mat, texName, packed);
                pbr["metallicFactor"] = 1f;
                pbr["roughnessFactor"] = 1f;
            }
            var bump = Texture(mat, "_BumpMap");
            if (bump != null && (!pbrShader || mat.IsKeywordEnabled("_NORMALMAP")))
            {
                var info = TextureInfo(mat, texName, ExportTexture(bump, true, true));
                info["scale"] = Float(mat, "_BumpScale", 1);
                json["normalTexture"] = info;
            }
            var occlusion = Texture(mat, "_OcclusionMap");
            if (occlusion != null)
            {
                // Unity reads G; glTF reads R. Repack without color conversion.
                var pixels = ReadPixels(occlusion, true, false);
                for (int i = 0; i < pixels.Length; i++) pixels[i] = new Color32(pixels[i].g, pixels[i].g, pixels[i].g, 255);
                int t = AddTexture(EncodePixels(pixels, occlusion.width, occlusion.height), occlusion, "occlusion");
                var info = TextureInfo(mat, texName, t);
                info["strength"] = Mathf.Clamp01(Float(mat, "_OcclusionStrength", 1));
                json["occlusionTexture"] = info;
            }
            if (mat.IsKeywordEnabled("_EMISSION") && mat.HasProperty("_EmissionColor"))
            {
                var emission = mat.GetColor("_EmissionColor"); // HDR emission is stored linear.
                float strength = Mathf.Max(1, Mathf.Max(emission.r, Mathf.Max(emission.g, emission.b)));
                json["emissiveFactor"] = new[] { Mathf.Max(0, emission.r) / strength, Mathf.Max(0, emission.g) / strength, Mathf.Max(0, emission.b) / strength };
                if (strength > 1)
                {
                    _extensionsUsed.Add("KHR_materials_emissive_strength");
                    if (!json.ContainsKey("extensions")) json["extensions"] = new Dictionary<string, object>();
                    ((Dictionary<string, object>)json["extensions"])["KHR_materials_emissive_strength"] = new Dictionary<string, object> { { "emissiveStrength", strength } };
                }
                var emissionMap = Texture(mat, "_EmissionMap");
                if (emissionMap != null) json["emissiveTexture"] = TextureInfo(mat, texName, ExportTexture(emissionMap, false));
            }
            bool alphaClip = Float(mat, "_AlphaClip", 0) > 0.5f || mat.IsKeywordEnabled("_ALPHATEST_ON");
            if (alphaClip || (mat.renderQueue >= 2450 && mat.renderQueue < 3000))
            {
                json["alphaMode"] = "MASK";
                json["alphaCutoff"] = Float(mat, "_Cutoff", 0.5f);
            }
            else if (mat.renderQueue >= 3000) json["alphaMode"] = "BLEND";
            // Opaque alpha tint does not imply alpha blending.
            if (Float(mat, "_Cull", 2) == 0) json["doubleSided"] = true;
            _materials.Add(json);
            _materialCache[id] = _materials.Count - 1;
            return _materials.Count - 1;
        }

        private Dictionary<string, object> TextureInfo(Material mat, string property, int texture)
        {
            var info = new Dictionary<string, object> { { "index", texture } };
            var scale = mat.HasProperty(property) ? mat.GetTextureScale(property) : Vector2.one;
            var offset = mat.HasProperty(property) ? mat.GetTextureOffset(property) : Vector2.zero;
            if (scale != Vector2.one || offset != Vector2.zero)
            {
                _extensionsUsed.Add("KHR_texture_transform");
                // v_gltf=1-v_unity: 1-(v*sy+oy) = v_gltf*sy + 1-sy-oy.
                info["extensions"] = new Dictionary<string, object>
                {
                    { "KHR_texture_transform", new Dictionary<string, object>
                        { { "scale", new[] { scale.x, scale.y } }, { "offset", new[] { offset.x, 1f - scale.y - offset.y } } } },
                };
            }
            return info;
        }

        // ---------- 贴图 ----------
        private int ExportTexture(Texture2D tex, bool linear, bool normal = false)
        {
            string key = tex.GetInstanceID() + ":" + linear + ":" + normal;
            if (_textureCache.TryGetValue(key, out int cached)) return cached;
            var pixels = ReadPixels(tex, linear, normal);
            int result = AddTexture(EncodePixels(pixels, tex.width, tex.height), tex, normal ? "normal" : "texture");
            _textureCache[key] = result;
            return result;
        }

        private int ExportMetalRough(Texture2D metallic, Texture2D albedo, float smoothScale, float metalScalar)
        {
            var source = metallic != null ? metallic : albedo;
            int w = source.width, h = source.height;
            var mp = metallic != null ? ReadPixels(metallic, true, false) : null;
            var ap = albedo != null ? ReadPixels(albedo, false, false) : null;
            var pixels = new Color32[w * h];
            for (int y = 0; y < h; y++) for (int x = 0; x < w; x++)
            {
                int i = y * w + x;
                float metal = mp != null ? mp[i].r / 255f : metalScalar;
                float smooth = ap != null ? ap[Math.Min(albedo.height - 1, y * albedo.height / h) * albedo.width + Math.Min(albedo.width - 1, x * albedo.width / w)].a / 255f : mp[i].a / 255f;
                pixels[i] = new Color32(255, (byte)Mathf.RoundToInt(Mathf.Clamp01(1 - smooth * smoothScale) * 255), (byte)Mathf.RoundToInt(Mathf.Clamp01(metal) * 255), 255);
            }
            return AddTexture(EncodePixels(pixels, w, h), source, "metallic-roughness");
        }

        private int AddTexture(byte[] png, Texture2D source, string name)
        {
            _images.Add(new Dictionary<string, object> { { "name", source.name + "_" + name }, { "mimeType", "image/png" }, { "bufferView", AddBufferView(png) } });
            _textures.Add(new Dictionary<string, object> { { "sampler", Sampler(source) }, { "source", _images.Count - 1 } });
            return _textures.Count - 1;
        }

        private int Sampler(Texture2D tex)
        {
            int Wrap(TextureWrapMode mode) => mode == TextureWrapMode.Clamp ? 33071 : mode == TextureWrapMode.Mirror ? 33648 : 10497;
            int mag = tex.filterMode == FilterMode.Point ? 9728 : 9729;
            int min = tex.mipmapCount <= 1 ? mag : tex.filterMode == FilterMode.Point ? 9984 : tex.filterMode == FilterMode.Trilinear ? 9987 : 9985;
            string key = mag + ":" + min + ":" + Wrap(tex.wrapModeU) + ":" + Wrap(tex.wrapModeV);
            if (_samplerCache.TryGetValue(key, out int cached)) return cached;
            _samplers.Add(new Dictionary<string, object> { { "magFilter", mag }, { "minFilter", min }, { "wrapS", Wrap(tex.wrapModeU) }, { "wrapT", Wrap(tex.wrapModeV) } });
            _samplerCache[key] = _samplers.Count - 1;
            return _samplers.Count - 1;
        }

        private static Color32[] ReadPixels(Texture2D tex, bool linear, bool normal)
        {
            var previous = RenderTexture.active;
            bool previousWrite = GL.sRGBWrite;
            var rt = RenderTexture.GetTemporary(tex.width, tex.height, 0, RenderTextureFormat.ARGB32, linear ? RenderTextureReadWrite.Linear : RenderTextureReadWrite.sRGB);
            Texture2D cpu = null;
            Material decode = null;
            try
            {
                GL.sRGBWrite = !linear && QualitySettings.activeColorSpace == ColorSpace.Linear;
                if (normal)
                {
                    var shader = Shader.Find("Hidden/Unity2ThreeJS/DecodeNormal");
                    if (shader == null || !shader.isSupported) throw new Exception("缺少或不支持法线解包 Shader，请重新注入导出器");
                    decode = new Material(shader);
                    var importer = AssetImporter.GetAtPath(AssetDatabase.GetAssetPath(tex)) as TextureImporter;
                    decode.SetFloat("_Packed", importer != null && importer.textureType == TextureImporterType.NormalMap ? 1 : 0);
                    Graphics.Blit(tex, rt, decode);
                }
                else Graphics.Blit(tex, rt);
                RenderTexture.active = rt;
                cpu = new Texture2D(tex.width, tex.height, TextureFormat.RGBA32, false, true);
                cpu.ReadPixels(new Rect(0, 0, tex.width, tex.height), 0, 0);
                cpu.Apply();
                return cpu.GetPixels32();
            }
            finally
            {
                RenderTexture.active = previous;
                GL.sRGBWrite = previousWrite;
                RenderTexture.ReleaseTemporary(rt);
                if (cpu != null) UnityEngine.Object.DestroyImmediate(cpu);
                if (decode != null) UnityEngine.Object.DestroyImmediate(decode);
            }
        }

        private static byte[] EncodePixels(Color32[] pixels, int width, int height)
        {
            var tex = new Texture2D(width, height, TextureFormat.RGBA32, false, true);
            try { tex.SetPixels32(pixels); tex.Apply(); return tex.EncodeToPNG(); }
            finally { UnityEngine.Object.DestroyImmediate(tex); }
        }

        // ---------- 相机 / 灯光 ----------
        private void CollectCamerasAndLights(ref int pointLights)
        {
#if UNITY_2023_1_OR_NEWER
            var cams = UnityEngine.Object.FindObjectsByType<Camera>(FindObjectsInactive.Exclude, FindObjectsSortMode.None);
            var lights = UnityEngine.Object.FindObjectsByType<Light>(FindObjectsInactive.Exclude, FindObjectsSortMode.None);
#else
            var cams = UnityEngine.Object.FindObjectsOfType<Camera>();
            var lights = UnityEngine.Object.FindObjectsOfType<Light>();
#endif
            foreach (var cam in cams)
            {
                if (!cam.isActiveAndEnabled || cam.targetTexture != null) continue;
                var p = cam.transform.position;
                var f = cam.transform.forward;
                _camerasOut.Add(new Dictionary<string, object>
                {
                    { "name", string.IsNullOrEmpty(cam.name) ? "Main Camera" : cam.name },
                    { "position", new[] { p.x, p.y, -p.z } },
                    { "target", new[] { p.x + f.x * 10f, p.y + f.y * 10f, -(p.z + f.z * 10f) } },
                    { "fov", cam.fieldOfView },
                });
            }
            foreach (var l in lights)
            {
                if (!l.isActiveAndEnabled) continue;
                if (l.type == LightType.Directional && _sun == null)
                {
                    _sun = new Dictionary<string, object> { { "intensity", Mathf.Clamp(l.intensity, 0.05f, 10f) } };
                }
                else if (l.type != LightType.Directional)
                {
                    pointLights++;
                }
            }
            if (_sun == null)
                _sun = new Dictionary<string, object> { { "intensity", 1.6f } };
        }

        // ---------- glTF 基础数据 ----------
        private int AddBufferView(byte[] bytes)
        {
            while (_bin.Count % 4 != 0) _bin.Add(0);
            int offset = _bin.Count;
            _bin.AddRange(bytes);
            _bufferViews.Add(new Dictionary<string, object>
            {
                { "buffer", 0 }, { "byteOffset", offset }, { "byteLength", bytes.Length },
            });
            return _bufferViews.Count - 1;
        }

        private int AddAccessorF32(float[] vals, int vecLen, string type, float[] min, float[] max)
        {
            var b = new byte[vals.Length * 4];
            Buffer.BlockCopy(vals, 0, b, 0, b.Length);
            var acc = new Dictionary<string, object>
            {
                { "bufferView", AddBufferView(b) },
                { "componentType", 5126 },
                { "count", vals.Length / vecLen },
                { "type", type },
            };
            if (min != null) acc["min"] = min;
            if (max != null) acc["max"] = max;
            _accessors.Add(acc);
            return _accessors.Count - 1;
        }

        private int AddAccessorU32(uint[] idx)
        {
            ulong max = 0;
            for (int i = 0; i < idx.Length; i++) if (idx[i] > max) max = idx[i];
            var b = new byte[idx.Length * 4];
            Buffer.BlockCopy(idx, 0, b, 0, b.Length);
            var acc = new Dictionary<string, object>
            {
                { "bufferView", AddBufferView(b) },
                { "componentType", 5125 },
                { "count", idx.Length },
                { "type", "SCALAR" },
            };
            if (idx.Length > 0) { acc["min"] = new[] { (float)idx.Min() }; acc["max"] = new[] { (float)max }; }
            _accessors.Add(acc);
            return _accessors.Count - 1;
        }

        private void BuildGlb(string sceneName)
        {
            var gltf = new Dictionary<string, object>
            {
                { "asset", new Dictionary<string, object> { { "version", "2.0" }, { "generator", "Unity2ThreeJS" } } },
                { "scene", 0 },
                { "scenes", new List<object> { new Dictionary<string, object> { { "name", sceneName }, { "nodes", _sceneRootNodes.ToList() } } } },
                { "nodes", _nodes },
                { "accessors", _accessors },
                { "bufferViews", _bufferViews },
                { "buffers", new List<object> { new Dictionary<string, object> { { "byteLength", _bin.Count } } } },
            };
            if (_meshes.Count > 0) gltf["meshes"] = _meshes;
            if (_materials.Count > 0) gltf["materials"] = _materials;
            if (_textures.Count > 0)
            {
                gltf["textures"] = _textures;
                gltf["images"] = _images;
                gltf["samplers"] = _samplers;
            }

            if (_extensionsUsed.Count > 0) gltf["extensionsUsed"] = _extensionsUsed.OrderBy(x => x).ToArray();
            string json = ToJson(gltf);
            var jsonBytes = Encoding.UTF8.GetBytes(json);
            int jsonPad = (4 - jsonBytes.Length % 4) % 4;
            int binLen = _bin.Count;
            int binPad = (4 - binLen % 4) % 4;
            int total = 12 + 8 + jsonBytes.Length + jsonPad + (binLen + binPad > 0 ? 8 + binLen + binPad : 0);

            var glb = new byte[total];
            using (var w = new BinaryWriter(new MemoryStream(glb)))
            {
                w.Write(0x46546C67); // magic 'glTF'
                w.Write(2);
                w.Write(total);
                w.Write(jsonBytes.Length + jsonPad);
                w.Write(0x4E4F534A); // 'JSON'
                w.Write(jsonBytes);
                for (int i = 0; i < jsonPad; i++) w.Write((byte)0x20);
                if (binLen + binPad > 0)
                {
                    w.Write(binLen + binPad);
                    w.Write(0x004E4942); // 'BIN'
                    w.Write(_bin.ToArray());
                    for (int i = 0; i < binPad; i++) w.Write((byte)0);
                }
            }
            GlbBytes = glb;
        }

        // ---------- 坐标转换 ----------
        private static float[] WorldMatrix(Transform tr)
        {
            var m = tr.localToWorldMatrix;
            var result = new float[16];
            // C * M * C, C=diag(1,1,-1,1), column-major.
            for (int col = 0; col < 4; col++) for (int row = 0; row < 4; row++)
                result[col * 4 + row] = m[row, col] * (row == 2 ? -1 : 1) * (col == 2 ? -1 : 1);
            return result;
        }

        private static float[] V3(Vector3 v, bool mirror = true) => new[] { v.x, v.y, mirror ? -v.z : v.z };
        private static float[] Q(Quaternion q) => new[] { -q.x, -q.y, q.z, q.w };
    }

    // ---------- 极简 JSON 序列化（Dictionary/List/基础类型） ----------
    private static string ToJson(object o)
    {
        var sb = new StringBuilder();
        WriteVal(sb, o);
        return sb.ToString();
    }

    private static void WriteVal(StringBuilder sb, object o)
    {
        if (o == null) { sb.Append("null"); return; }
        if (o is string s) { sb.Append('"').Append(Escape(s)).Append('"'); return; }
        if (o is bool b) { sb.Append(b ? "true" : "false"); return; }
        if (o is float f) { WriteFloat(sb, f); return; }
        if (o is double d) { WriteFloat(sb, (float)d); return; }
        if (o is int || o is uint || o is long) { sb.Append(Convert.ToString(o, CultureInfo.InvariantCulture)); return; }
        if (o is Array arr)
        {
            sb.Append('[');
            for (int i = 0; i < arr.Length; i++) { if (i > 0) sb.Append(','); WriteVal(sb, arr.GetValue(i)); }
            sb.Append(']');
            return;
        }
        if (o is IDictionary<string, object> dict)
        {
            sb.Append('{');
            bool first = true;
            foreach (var kv in dict)
            {
                if (!first) sb.Append(',');
                first = false;
                sb.Append('"').Append(Escape(kv.Key)).Append("\":");
                WriteVal(sb, kv.Value);
            }
            sb.Append('}');
            return;
        }
        // 泛型/非泛型集合（List<int> 等）统一走这里；string 已在前面提前返回
        if (o is System.Collections.IEnumerable en)
        {
            sb.Append('[');
            bool first = true;
            foreach (var item in en)
            {
                if (!first) sb.Append(',');
                first = false;
                WriteVal(sb, item);
            }
            sb.Append(']');
            return;
        }
        // bool/int 装箱外的原始类型兜底
        sb.Append(Convert.ToString(o, CultureInfo.InvariantCulture));
    }

    private static void WriteFloat(StringBuilder sb, float f)
    {
        if (float.IsNaN(f) || float.IsInfinity(f)) f = 0f;
        sb.Append(f.ToString("R", CultureInfo.InvariantCulture));
    }

    private static string Escape(string s) =>
        s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", "\\n").Replace("\r", "\\r").Replace("\t", "\\t");
}
