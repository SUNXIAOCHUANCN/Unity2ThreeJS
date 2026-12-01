using System;
using System.IO;
using System.Collections.Generic;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

public static class UnityFixture
{
    [Serializable] public class Sample { public string name; public Vector3[] world; }
    [Serializable] public class Samples { public List<Sample> samples = new List<Sample>(); }
    public static void Run()
    {
        try
        {
            EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
            PlayerSettings.colorSpace = ColorSpace.Linear;
            var material = new Material(Shader.Find("Standard")) { name = "FixturePBR" };
            material.SetColor("_Color", new Color(0.5f, 0.7f, 0.9f, 0.8f));
            material.SetFloat("_Metallic", 0.35f);
            material.SetFloat("_Glossiness", 0.908f);
            material.SetFloat("_BumpScale", 0.25f);
            AssetDatabase.CreateAsset(material, "Assets/FixturePBR.mat");
            var tex = new Texture2D(2, 2, TextureFormat.RGBA32, false);
            tex.SetPixels32(new[] { new Color32(255, 0, 0, 255), new Color32(0, 255, 0, 128), new Color32(0, 0, 255, 64), new Color32(128, 128, 128, 255) });
            tex.Apply();
            File.WriteAllBytes("Assets/Color.png", tex.EncodeToPNG());
            tex.SetPixels32(new[] { new Color32(180, 180, 240, 255), new Color32(180, 180, 240, 255), new Color32(180, 180, 240, 255), new Color32(180, 180, 240, 255) });
            tex.Apply();
            File.WriteAllBytes("Assets/Normal.png", tex.EncodeToPNG());
            AssetDatabase.Refresh();
            var importer = (TextureImporter)AssetImporter.GetAtPath("Assets/Color.png");
            importer.textureCompression = TextureImporterCompression.Uncompressed;
            importer.filterMode = FilterMode.Point; importer.wrapMode = TextureWrapMode.Clamp;
            importer.SaveAndReimport();
            var normalImporter = (TextureImporter)AssetImporter.GetAtPath("Assets/Normal.png");
            normalImporter.textureType = TextureImporterType.NormalMap;
            normalImporter.textureCompression = TextureImporterCompression.Uncompressed;
            normalImporter.SaveAndReimport();
            material.mainTexture = AssetDatabase.LoadAssetAtPath<Texture2D>("Assets/Color.png");
            material.mainTextureScale = new Vector2(2, 3);
            material.mainTextureOffset = new Vector2(0.1f, 0.2f);
            material.SetTexture("_BumpMap", AssetDatabase.LoadAssetAtPath<Texture2D>("Assets/Normal.png"));
            material.EnableKeyword("_NORMALMAP");
            tex.SetPixels32(new[] { new Color32(128, 0, 0, 64), new Color32(128, 0, 0, 64), new Color32(128, 0, 0, 64), new Color32(128, 0, 0, 64) });
            tex.Apply(); File.WriteAllBytes("Assets/Metal.png", tex.EncodeToPNG()); AssetDatabase.Refresh();
            var metalImporter = (TextureImporter)AssetImporter.GetAtPath("Assets/Metal.png");
            metalImporter.sRGBTexture = false; metalImporter.textureCompression = TextureImporterCompression.Uncompressed; metalImporter.SaveAndReimport();
            var mapped = new Material(material) { name = "MappedPBR" };
            mapped.SetTexture("_MetallicGlossMap", AssetDatabase.LoadAssetAtPath<Texture2D>("Assets/Metal.png"));
            mapped.SetFloat("_GlossMapScale", 0.5f); mapped.EnableKeyword("_METALLICGLOSSMAP");
            AssetDatabase.CreateAsset(mapped, "Assets/Mapped.mat");
            var mappedCube = GameObject.CreatePrimitive(PrimitiveType.Cube); mappedCube.name = "Mapped";
            mappedCube.GetComponent<Renderer>().sharedMaterial = mapped;
            var alphaSmooth = new Material(material) { name = "AlphaSmoothPBR" };
            alphaSmooth.SetFloat("_SmoothnessTextureChannel", 1); alphaSmooth.SetFloat("_GlossMapScale", 0.5f);
            alphaSmooth.EnableKeyword("_SMOOTHNESS_TEXTURE_ALBEDO_CHANNEL_A");
            AssetDatabase.CreateAsset(alphaSmooth, "Assets/AlphaSmooth.mat");
            var alphaCube = GameObject.CreatePrimitive(PrimitiveType.Cube); alphaCube.name = "AlphaSmooth";
            alphaCube.GetComponent<Renderer>().sharedMaterial = alphaSmooth;
            var unlit = new Material(Shader.Find("Unlit/Texture")) { name = "Unlit" };
            unlit.mainTexture = material.mainTexture; AssetDatabase.CreateAsset(unlit, "Assets/Unlit.mat");
            var unlitCube = GameObject.CreatePrimitive(PrimitiveType.Cube); unlitCube.name = "UnlitItem";
            unlitCube.GetComponent<Renderer>().sharedMaterial = unlit;
            var singular = GameObject.CreatePrimitive(PrimitiveType.Cube); singular.name = "Singular";
            singular.transform.localScale = new Vector3(0, 1, 1); singular.GetComponent<Renderer>().sharedMaterial = material;
            for (int i = 0; i < 2; i++)
            {
                var layout = new GameObject("LayoutGroup" + i);
                var part = GameObject.CreatePrimitive(PrimitiveType.Cube); part.name = "Part";
                part.transform.SetParent(layout.transform, false); part.transform.localPosition = new Vector3(i, 0, 0);
                part.GetComponent<Renderer>().sharedMaterial = material;
            }
            var root = new GameObject("PrefabSource");
            var child = GameObject.CreatePrimitive(PrimitiveType.Cube); child.name = "Body";
            child.transform.SetParent(root.transform, false);
            child.GetComponent<Renderer>().sharedMaterial = material;
            PrefabUtility.SaveAsPrefabAsset(root, "Assets/Fixture.prefab");
            UnityEngine.Object.DestroyImmediate(root);
            var prefab = AssetDatabase.LoadAssetAtPath<GameObject>("Assets/Fixture.prefab");
            for (int i = 0; i < 6; i++)
            {
                var instance = (GameObject)PrefabUtility.InstantiatePrefab(prefab);
                instance.name = "Prop" + i;
                instance.transform.position = new Vector3(i * 4, i, -i);
                instance.transform.rotation = Quaternion.Euler(22, 69, -18);
                instance.transform.localScale = new Vector3(i == 1 ? -2 : 2, 1, 3);
                if (i == 2) instance.transform.GetChild(0).localPosition = new Vector3(1, 0, 0);
                if (i == 3)
                {
                    var alternate = new Material(material) { name = "Alternate" };
                    alternate.color = Color.red;
                    AssetDatabase.CreateAsset(alternate, "Assets/Alternate.mat");
                    instance.GetComponentInChildren<Renderer>().sharedMaterial = alternate;
                }
                if (i == 4)
                {
                    var block = new MaterialPropertyBlock(); block.SetColor("_Color", Color.green);
                    instance.GetComponentInChildren<Renderer>().SetPropertyBlock(block);
                }
            }
            // >32 meshes forces model root traversal through this scaled parent.
            var container = new GameObject("ShearedContainer");
            container.transform.localScale = new Vector3(2, 1, 3);
            for (int i = 0; i < 34; i++)
            {
                var cube = GameObject.CreatePrimitive(PrimitiveType.Cube);
                cube.name = "Shear" + i;
                cube.transform.SetParent(container.transform, false);
                cube.transform.localPosition = new Vector3(i, 2, 1);
                cube.transform.localRotation = Quaternion.Euler(10, 25, 5);
                cube.GetComponent<Renderer>().sharedMaterial = material;
            }
            var samples = new Samples();
            foreach (var filter in UnityEngine.Object.FindObjectsOfType<MeshFilter>())
            {
                var vertices = filter.sharedMesh.vertices;
                for (int i = 0; i < vertices.Length; i++)
                {
                    vertices[i] = filter.transform.TransformPoint(vertices[i]);
                    vertices[i].z = -vertices[i].z;
                }
                samples.samples.Add(new Sample { name = filter.transform.parent != null && (filter.name == "Body" || filter.transform.parent.name.StartsWith("LayoutGroup")) ? filter.transform.parent.name : filter.name, world = vertices });
            }
            var args = Environment.GetCommandLineArgs(); string output = null;
            for (int i = 0; i < args.Length - 1; i++) if (args[i] == "--u2t-out") output = args[i + 1];
            Directory.CreateDirectory(output);
            File.WriteAllText(Path.Combine(output, "expected.json"), JsonUtility.ToJson(samples));
            EditorSceneManager.SaveScene(EditorSceneManager.GetActiveScene(), "Assets/Fixture.unity");
            AssetDatabase.SaveAssets();
            Unity2ThreeExport.ExportCurrentScene("Fixture", output);
            EditorApplication.Exit(0);
        }
        catch (Exception e) { Debug.LogException(e); EditorApplication.Exit(1); }
    }
}
