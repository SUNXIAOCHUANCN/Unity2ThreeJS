import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Document } from '@gltf-transform/core'
import { KHRTextureTransform, KHRMaterialsUnlit } from '@gltf-transform/extensions'
import { mat4, quat, vec3 } from 'gl-matrix'
import { decomposeTRS, decomposeToTransform, normalizationMatrix, walkWorld } from '../src/util/mat.js'
import { makeIO, makeSignature } from '../src/pipeline/glb.js'
import { splitScene } from '../src/pipeline/split.js'

function composeTransform(t) {
  // XYZ Euler -> quaternion, independent of the decomposition implementation.
  const [x, y, z] = t.rotation.map(n => n * Math.PI / 360)
  const a = Math.cos(x), b = Math.cos(y), c = Math.cos(z), d = Math.sin(x), e = Math.sin(y), f = Math.sin(z)
  return mat4.fromRotationTranslationScale(mat4.create(), [d*b*c+a*e*f, a*e*c-d*b*f, a*b*f+d*e*c, a*b*c-d*e*f], t.position, t.scale)
}
function close(a, b, tolerance = 1e-6) {
  assert.equal(a.length, b.length)
  a.forEach((n, i) => assert.ok(Math.abs(n - b[i]) <= tolerance, `${i}: ${n} != ${b[i]}`))
}
function points(root, parent = mat4.create()) {
  const output = []
  for (const {node, world} of walkWorld([root], parent)) {
    for (const p of node.getMesh()?.listPrimitives() || []) {
      const pos = p.getAttribute('POSITION')
      for (let i = 0; i < pos.getCount(); i++) output.push(vec3.transformMat4([], pos.getElement(i, []), world))
    }
  }
  return output.sort((a,b) => a[0]-b[0] || a[1]-b[1] || a[2]-b[2])
}
function geometry(doc) {
  const buffer = doc.createBuffer()
  const pos = doc.createAccessor().setType('VEC3').setArray(new Float32Array([0,0,0, 1,0,0, 0,1,0])).setBuffer(buffer)
  const norm = doc.createAccessor().setType('VEC3').setArray(new Float32Array([0,0,1, 0,0,1, 0,0,1])).setBuffer(buffer)
  const indices = doc.createAccessor().setType('SCALAR').setArray(new Uint16Array([0,1,2])).setBuffer(buffer)
  return doc.createMesh('Triangle').addPrimitive(doc.createPrimitive().setAttribute('POSITION',pos).setAttribute('NORMAL',norm).setIndices(indices))
}
async function split(doc, sidecar = null, unitScale = 1) {
  const dir = await mkdtemp(join(tmpdir(), 'u2t-fidelity-'))
  const io = makeIO(), glbPath = join(dir, 'scene.glb'), gobjectDir = join(dir, 'models')
  await io.write(glbPath, doc)
  const args = {io, glbPath, sidecar, gobjectDir, unitScale, sceneName:'Fixture'}
  return {result:await splitScene(args), args, dir, io}
}

test('signed TRS: random rotations, nonuniform and negative scales, Euler poles', () => {
  for (let i=0;i<200;i++) {
    const q = quat.fromEuler([], i*31.7, i === 0 ? 90 : i*17.3, -i*13.9)
    const scale = [(i%2 ? -1 : 1)*2.13, (i%3 ? 1 : -1)*0.6, 3.9]
    const m = mat4.fromRotationTranslationScale([],q,[i/3,2,-5],scale)
    close(composeTransform(decomposeToTransform(m)),m,2e-7)
  }
  const shear = [1,0,0,0, 0.5,1,0,0, 0,0,1,0, 0,0,0,1]
  assert.equal(decomposeTRS(shear),null)
  assert.equal(decomposeTRS(mat4.fromScaling([], [0,1,1])),null)
  assert.throws(() => decomposeToTransform(shear),/剪切/)
  assert.throws(() => decomposeTRS(Array(16).fill(NaN)),/有限/)
})

test('content signature excludes root placement but includes descendant transforms/materials', () => {
  const doc = new Document(), mesh = geometry(doc)
  const a=doc.createNode('A').addChild(doc.createNode().setMesh(mesh))
  const b=doc.createNode('B').setTranslation([10,0,0]).addChild(doc.createNode().setMesh(mesh))
  assert.equal(makeSignature(a,doc),makeSignature(b,doc))
  b.listChildren()[0].setTranslation([0,1,0])
  assert.notEqual(makeSignature(a,doc),makeSignature(b,doc))
})

test('canonical extraction preserves child transforms and converts non-meter units', async () => {
  const doc=new Document(), scene=doc.createScene(), mesh=geometry(doc)
  const roots=[]
  for(let i=0;i<2;i++) {
    const n=doc.createNode('Prop').setTranslation([5+i*4,2,0]).setRotation(quat.fromEuler([],25,60,-10)).setScale([-2,1,3])
      .addChild(doc.createNode('child').setMesh(mesh).setTranslation([1,0,0]).setRotation(quat.fromEuler([],0,20,10)))
    scene.addChild(n);roots.push(n)
  }
  const expected=roots.map(n=>points(n).map(p=>p.map(v=>v*0.01)))
  const {result,io}=await split(doc,null,0.01)
  assert.equal(result.models.length,1);assert.equal(result.sceneDoc.assets.length,2)
  const model=await io.read(join(result.models[0].dir,'model.glb'))
  result.sceneDoc.assets.forEach((a,i)=>{
    const actual=points(model.getRoot().listScenes()[0].listChildren()[0],composeTransform(a.transform))
    actual.forEach((p,k)=>close(p,expected[i][k],1e-6))
  })
})

test('Unity exact world matrix shear/singular fallback preserves world geometry and normals', async () => {
  const doc=new Document(),scene=doc.createScene(),mesh=geometry(doc)
  const def=doc.createNode('Definition').setExtras({u2tModel:'key',u2tRoot:true}).addChild(doc.createNode('Triangle').setMesh(mesh).setTranslation([1,0,0]))
  scene.addChild(def)
  const matrices=[
    [2,0,0,0, 0.5,1,0,0, 0,0,-3,0, 10,3,-2,1],
    [0,0,0,0, 0,1,0,0, 0,0,1,0, 4,1,2,1],
  ]
  matrices.forEach((m,i)=>scene.addChild(doc.createNode('Placed'+i).setExtras({u2tModel:'key',u2tWorldMatrix:m})))
  const expected=matrices.map(m=>points(def,m))
  const {result,io}=await split(doc,{format:'unity2three'})
  assert.equal(result.models.length,2);assert.equal(result.sceneDoc.assets.length,2)
  for(let i=0;i<result.sceneDoc.assets.length;i++) {
    const asset=result.sceneDoc.assets[i], model=await io.read(join(result.models[i].dir,'model.glb'))
    const actual=points(model.getRoot().listScenes()[0].listChildren()[0],composeTransform(asset.transform))
    actual.forEach((p,k)=>close(p,expected[i][k]))
    for(const p of model.getRoot().listMeshes().flatMap(m=>m.listPrimitives())) {
      for(const value of p.getAttribute('NORMAL')?.getArray() || []) assert.ok(Number.isFinite(value))
    }
  }
})

test('texture transforms, normal scale and unlit extensions survive splitting', async () => {
  const doc=new Document(), scene=doc.createScene(), mesh=geometry(doc), material=doc.createMaterial('PBR')
  // A valid 1x1 PNG; no image decode is required by NodeIO.
  const image=doc.createTexture().setMimeType('image/png').setImage(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64'))
  material.setBaseColorTexture(image).setNormalTexture(image).setNormalScale(0.25).setMetallicFactor(0.35).setRoughnessFactor(0.092)
  material.getBaseColorTextureInfo().setExtension('KHR_texture_transform',doc.createExtension(KHRTextureTransform).createTransform().setScale([2,3]).setOffset([0.1,-2.2]))
  material.setExtension('KHR_materials_unlit',doc.createExtension(KHRMaterialsUnlit).createUnlit())
  mesh.listPrimitives()[0].setMaterial(material)
  scene.addChild(doc.createNode('Prop').setMesh(mesh))
  const {result,io,args}=await split(doc)
  const sub=await io.read(join(result.models[0].dir,'model.glb')), m=sub.getRoot().listMaterials()[0]
  close([m.getMetallicFactor(),m.getRoughnessFactor(),m.getNormalScale()],[0.35,0.092,0.25])
  assert.ok(m.getExtension('KHR_materials_unlit'))
  close(m.getBaseColorTextureInfo().getExtension('KHR_texture_transform').getOffset(),[0.1,-2.2])
  const again=await splitScene(args)
  assert.equal(again.models[0].reused,true)
})

test('changed assets do not overwrite existing suffixed assets and reruns reuse them',async()=>{
  const doc=new Document(),scene=doc.createScene(),mesh=geometry(doc)
  scene.addChild(doc.createNode('Prop').setMesh(mesh))
  const {result,args,io}=await split(doc)
  mesh.listPrimitives()[0].getAttribute('POSITION').setElement(1,[2,0,0])
  await io.write(args.glbPath,doc)
  const second=await splitScene(args),third=await splitScene(args)
  assert.notEqual(second.models[0].slug,result.models[0].slug)
  assert.equal(third.models[0].slug,second.models[0].slug)
  assert.equal(third.models[0].reused,true)
  const original=await io.read(join(result.models[0].dir,'model.glb'))
  assert.equal(original.getRoot().listMeshes()[0].listPrimitives()[0].getAttribute('POSITION').getElement(1,[])[0],1)
})
