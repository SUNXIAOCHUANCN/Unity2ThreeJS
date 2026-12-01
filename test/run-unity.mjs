/** Isolated Unity compiler/export integration test; never opens the user's project. */
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, copyFile, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { mat4, quat, vec3 } from 'gl-matrix'
import { listUnityExes } from '../src/pipeline/unityProject.js'
import { splitScene } from '../src/pipeline/split.js'
import { makeIO } from '../src/pipeline/glb.js'
import { walkWorld } from '../src/util/mat.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const project = await mkdtemp(join(tmpdir(), 'u2t-unity-integration-'))
const exe = process.env.U2T_UNITY_EXE || listUnityExes().find(e => e.version.startsWith('2022.3'))?.exe || listUnityExes()[0]?.exe
assert.ok(exe, 'Unity editor missing; set U2T_UNITY_EXE')
await mkdir(join(project,'Assets/Editor/Unity2ThreeJS'),{recursive:true})
await mkdir(join(project,'Packages'),{recursive:true})
await mkdir(join(project,'ProjectSettings'),{recursive:true})
await writeFile(join(project,'ProjectSettings/ProjectVersion.txt'),'m_EditorVersion: 2022.3.62f3c1\n')
await writeFile(join(project,'Packages/manifest.json'),JSON.stringify({dependencies:{'com.unity.modules.physics':'1.0.0','com.unity.modules.imageconversion':'1.0.0','com.unity.modules.jsonserialize':'1.0.0','com.unity.modules.animation':'1.0.0'}}))
for(const name of ['Exporter.cs','DecodeNormal.shader']) await copyFile(join(root,'unity',name),join(project,'Assets/Editor/Unity2ThreeJS',name))
await copyFile(join(root,'test/UnityFixture.cs'),join(project,'Assets/Editor/UnityFixture.cs'))
console.log(`Unity test project: ${project}`)

async function run(output, log) {
  const logPath=join(project,log)
  await new Promise((resolve,reject)=>{
    const child=spawn(exe,['-batchmode','-projectPath',project,'-executeMethod','UnityFixture.Run','-logFile',logPath,'--u2t-out',join(project,output)],{windowsHide:true,stdio:'ignore'})
    const timeout=setTimeout(()=>{child.kill();reject(new Error(`Unity timeout: ${logPath}`))},15*60_000)
    child.on('error',e=>{clearTimeout(timeout);reject(e)})
    child.on('exit',code=>{clearTimeout(timeout);code===0?resolve():reject(new Error(`Unity exited ${code}: ${logPath}`))})
  })
  const logText=await readFile(logPath,'utf8')
  assert.ok(!/error CS\d+|Shader error|Aborting batchmode/.test(logText),logPath)
  console.log(logText.match(/\[U2T\] 导出完成[^\r\n]*/)?.[0] || 'Unity export completed')
}

// Small RGBA8 PNG decoder for our generated, non-interlaced Unity test images.
function pixels(png) {
  let width,height,depth,type;const idat=[]
  for(let off=8;off<png.length;) {
    const size=png.readUInt32BE(off),kind=png.toString('ascii',off+4,off+8),data=png.subarray(off+8,off+8+size)
    if(kind==='IHDR'){width=data.readUInt32BE(0);height=data.readUInt32BE(4);depth=data[8];type=data[9];assert.equal(data[12],0)}
    if(kind==='IDAT')idat.push(data)
    off+=size+12
  }
  assert.equal(depth,8);assert.equal(type,6)
  const data=inflateSync(Buffer.concat(idat)),stride=width*4,out=Buffer.alloc(stride*height)
  const paeth=(a,b,c)=>{const p=a+b-c,aa=Math.abs(p-a),bb=Math.abs(p-b),cc=Math.abs(p-c);return aa<=bb&&aa<=cc?a:bb<=cc?b:c}
  for(let y=0;y<height;y++){
    const filter=data[y*(stride+1)]
    for(let x=0;x<stride;x++){
      const a=x>=4?out[y*stride+x-4]:0,b=y?out[(y-1)*stride+x]:0,c=y&&x>=4?out[(y-1)*stride+x-4]:0
      out[y*stride+x]=(data[y*(stride+1)+x+1]+[0,a,b,Math.floor((a+b)/2),paeth(a,b,c)][filter])&255
    }
  }
  return [...out]
}
function parseGLB(bytes){const len=bytes.readUInt32LE(12);return {json:JSON.parse(bytes.subarray(20,20+len)),bin:bytes.subarray(28+len)}}
function imagePixels(glb,index){const image=glb.json.images[glb.json.textures[index].source],view=glb.json.bufferViews[image.bufferView];return pixels(glb.bin.subarray(view.byteOffset||0,(view.byteOffset||0)+view.byteLength))}

await run('out','unity.log')
const bytes=await readFile(join(project,'out/scene.glb')),glb=parseGLB(bytes)
const material=glb.json.materials.find(m=>m.name==='FixturePBR'&&m.pbrMetallicRoughness.baseColorFactor[2]>0.5)
assert.ok(Math.abs(material.pbrMetallicRoughness.metallicFactor-0.35)<1e-6)
assert.ok(Math.abs(material.pbrMetallicRoughness.roughnessFactor-0.092)<1e-6)
assert.equal(material.normalTexture.scale,0.25)
assert.deepEqual(material.pbrMetallicRoughness.baseColorTexture.extensions.KHR_texture_transform.scale,[2,3])
assert.deepEqual(imagePixels(glb,material.pbrMetallicRoughness.baseColorTexture.index),[0,0,255,64,128,128,128,255,255,0,0,255,0,255,0,128])
const normal=imagePixels(glb,material.normalTexture.index)
assert.ok(normal[0]>128&&normal[1]<128&&normal[2]>200,'decoded normal orientation')
const mapped=glb.json.materials.find(m=>m.name==='Mapped').pbrMetallicRoughness
assert.equal(mapped.metallicFactor,1);assert.equal(mapped.roughnessFactor,1)
assert.deepEqual(imagePixels(glb,mapped.metallicRoughnessTexture.index).slice(0,4),[255,223,128,255])
const alpha=glb.json.materials.find(m=>m.name==='AlphaSmooth').pbrMetallicRoughness
assert.deepEqual(imagePixels(glb,alpha.metallicRoughnessTexture.index).slice(0,4),[255,223,89,255])
assert.ok(glb.json.materials.find(m=>m.name==='Unlit').extensions.KHR_materials_unlit)
console.log('PASS Unity material factors, normal decode, RGBA pixels, UV transform, channel packing and unlit')

const io=makeIO(),sidecar=JSON.parse(await readFile(join(project,'out/sidecar.json'),'utf8'))
const result=await splitScene({io,glbPath:join(project,'out/scene.glb'),sidecar,gobjectDir:join(project,'models'),sceneName:'Fixture'})
const expected=JSON.parse(await readFile(join(project,'out/expected.json'),'utf8')).samples
assert.equal(result.sceneDoc.assets.length,expected.length)
const docs=new Map()
for(const model of result.models)docs.set('models/'+model.slug,await io.read(join(model.dir,'model.glb')))
for(const sample of expected){
  const asset=result.sceneDoc.assets.find(a=>a.name===sample.name);assert.ok(asset,sample.name)
  const [x,y,z]=asset.transform.rotation.map(v=>v*Math.PI/360)
  const q=[Math.sin(x)*Math.cos(y)*Math.cos(z)+Math.cos(x)*Math.sin(y)*Math.sin(z),Math.cos(x)*Math.sin(y)*Math.cos(z)-Math.sin(x)*Math.cos(y)*Math.sin(z),Math.cos(x)*Math.cos(y)*Math.sin(z)+Math.sin(x)*Math.sin(y)*Math.cos(z),Math.cos(x)*Math.cos(y)*Math.cos(z)-Math.sin(x)*Math.sin(y)*Math.sin(z)]
  const T=mat4.fromRotationTranslationScale([],q,asset.transform.position,asset.transform.scale),actual=[]
  for(const {node,world} of walkWorld(docs.get(asset.ref).getRoot().listScenes()[0].listChildren(),T))
    for(const p of node.getMesh()?.listPrimitives()||[]){const pos=p.getAttribute('POSITION');for(let i=0;i<pos.getCount();i++)actual.push(vec3.transformMat4([],pos.getElement(i,[]),world))}
  for(const p of sample.world)assert.ok(actual.some(v=>Math.hypot(v[0]-p.x,v[1]-p.y,v[2]-p.z)<1e-4),sample.name+' world vertex')
}
const asset=name=>result.sceneDoc.assets.find(a=>a.name===name)
assert.equal(asset('Prop0').ref,asset('Prop1').ref)
assert.equal(asset('Prop0').ref,asset('Prop5').ref)
for(const n of ['Prop2','Prop3','Prop4'])assert.notEqual(asset('Prop0').ref,asset(n).ref)
assert.notEqual(asset('LayoutGroup0').ref,asset('LayoutGroup1').ref)
const override=docs.get(asset('Prop4').ref).getRoot().listMaterials()[0]
assert.deepEqual(override.getBaseColorFactor(),[0,1,0,1])
console.log(`PASS ${expected.length} Unity instances: final world vertices, mirrored/sheared/singular transforms, prefab and property block overrides`)

await run('out-repeat','unity-repeat.log')
assert.deepEqual(await readFile(join(project,'out-repeat/scene.glb')),bytes,'identical Unity scene must export identical GLB across processes')
console.log('PASS deterministic Unity export across editor processes')
console.log(`All Unity integration checks passed. Artifacts retained: ${project}`)
