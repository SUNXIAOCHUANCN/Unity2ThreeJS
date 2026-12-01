/**
 * 输出文档构造：assets/models/<slug>/meta.json、scenes/<id>/scene.json、threejs/view.json。
 * 字段严格对齐 3D-Layout 的 src/core/types.ts（gen-manifest.mjs 直接收录）。
 */

const r4 = v => Math.round(v * 1e4) / 1e4

export function buildModelMeta({ slug, name, dims, unitScale }) {
  return {
    id: slug,
    name: name || slug,
    category: 'imported',
    tags: [],
    dimensions: { w: r4(dims[0]), d: r4(dims[2]), h: r4(dims[1]) },
    source: { type: 'glb', file: 'model.glb' },
    normalized: { unitScale, origin: 'base-center', up: '+Y' },
  }
}

export function buildSceneDoc({ sceneSlug, sceneName, assets, cameras, environment, sceneBounds }) {
  // 地面：按场景包围盒放大取整，缺省 16×16
  const gx = sceneBounds
    ? Math.max(4, Math.ceil(Math.max(sceneBounds.max[0] - sceneBounds.min[0], sceneBounds.max[2] - sceneBounds.min[2]) * 2))
    : 16
  return {
    meta: { id: sceneSlug, name: sceneName, version: 1, unit: 'm', up: '+Y' },
    environment: {
      background: environment?.background ?? '#1c2128',
      sunIntensity: environment?.sunIntensity ?? 1.6,
      ground: { size: [gx, gx], receiveShadow: true },
    },
    assets,
    cameras,
  }
}

export function buildViewDoc({ cameras }) {
  const view = { grid: { enabled: true } }
  if (cameras.length) view.cameraId = cameras[0].id
  return view
}
