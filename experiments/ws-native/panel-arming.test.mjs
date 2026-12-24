// SPDX-License-Identifier: AGPL-3.0-or-later
// Host-only, actual SDK PanelHost/PanelClient iframe, ControlLink and compiled mod panel.
// Fake ops report the entire TinkerGlass session running; no device APIs.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from '../ws-host/node_modules/playwright-core/index.mjs';
const sdk=process.env.TG_SDK_ROOT, panelPath=process.env.TG_PANEL_PATH, chrome=process.env.CHROME_BIN;
const mod=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
test('real sandboxed SDK1.6 panel arms browser pairing while the global session is running; refusal shows no code', {
  timeout:30000,skip:!sdk||!panelPath||!chrome,
},async t=>{
  const {build}=createRequire(join(sdk,'package.json'))('esbuild');
  const manifest=JSON.parse(await readFile(join(mod,'mod.json'),'utf8'));
  const panel=await readFile(panelPath,'utf8');
  assert.equal(manifest.menu[0].run,'screencast_bridge');
  const fixture=await build({stdin:{resolveDir:sdk,contents:
`import {PanelHost} from ${JSON.stringify(join(sdk,'host/web/src/lib/panel-host.ts'))};
import {panelDocument} from ${JSON.stringify(join(sdk,'host/web/src/lib/panel-frame.ts'))};
const manifest=${JSON.stringify(manifest)}, doc=${JSON.stringify(panel)};
import {ControlLink, FrameReader, ClientMessage, ServerMessage, Code, Role, PROTOCOL, FIELD_MAX, frame} from ${JSON.stringify(join(sdk,'host/core/src/link.ts'))};
import {device} from ${JSON.stringify(join(sdk,'host/core/src/contract.ts'))};
const state=window.fixture={launches:[],running:true,statusReads:0,configReads:0,limit:FIELD_MAX['launch.args']-1};
const busy=new URL(location.href).searchParams.has('busy');
const denied=()=>{throw Error('fake host forbids this operation');};
const reader=new FrameReader(), out=[];let wake;
const push=m=>{out.push(frame(ServerMessage.encode(m).finish()));wake?.();};
const pipe={async send(bytes){for(const f of reader.push(bytes)){
  const m=ClientMessage.decode(f.payload).body;
  if(m?.$case==='hello')push({body:{$case:'welcome',value:{protocol:PROTOCOL,version:'test'}}});
  if(m?.$case==='request'){
    const q=m.value;if(q.body?.$case!=='launch')denied();
    const l=q.body.value;state.launches.push(l);
    await new Promise(r=>setTimeout(r,150));
    push({body:{$case:'response',value:{id:q.id,code:busy?Code.FAILED:Code.OK,message:busy?'stop the existing Screen Cast bridge before browser pairing':'',body:busy?undefined:{$case:'launch',value:{pid:123,ready:true}}}}});
  }
}},async recv(){while(!out.length)await new Promise(r=>{wake=r;});return out.shift();},async close(){}};
const link=new ControlLink(pipe);
await link.hello(Role.WEB_APP,'fixture');
window.link=link;
const ops={getStatus:async()=>{state.statusReads++; return {installed:true,version:manifest.version,running:state.running};},
getConfig:async()=>{state.configReads++;return {};},readAsset:denied,setConfig:denied,readData:denied,writeData:denied,removeData:denied,
readFile:denied,getPreference:async()=>null,setPreference:denied,requestRestart:denied,openStream:denied,startCapture:denied,
launch:async(index,args)=>{const {pid}=await link.launch({entry:manifest.id+'.'+index,args,replace:true,readyTimeoutMs:device.limits.link_ready_max_ms});return {pid};}};
const iframe=document.createElement('iframe');iframe.title='screencast panel';iframe.setAttribute('sandbox','allow-scripts');iframe.style.width='100%';iframe.style.height='1000px';
iframe.addEventListener('load',()=>{const channel=new MessageChannel();window.host=new PanelHost(channel.port1,manifest,ops);
iframe.contentWindow.postMessage({type:'tinkerglass-panel',version:1,manifest},'*',[channel.port2]);},{once:true});
iframe.srcdoc=panelDocument(doc,'','dark');document.body.append(iframe);`},bundle:true,format:'esm',platform:'browser',write:false,logLevel:'silent'});
  const server=createServer((req,res)=>{
    if(req.url?.startsWith('/?')||req.url==='/')res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><meta charset=utf-8><title>Fake SDK panel host</title><script type=module src="/fixture.mjs"></script>');
    else if(req.url==='/fixture.mjs')res.writeHead(200,{'Content-Type':'text/javascript'}).end(fixture.outputFiles[0].contents);
    else res.writeHead(404).end();
  });
  await new Promise((ok,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',ok);});
  t.after(async()=>{server.closeAllConnections();await new Promise(ok=>server.close(ok));});
  const base='http://127.0.0.1:'+server.address().port;
  const browser=await chromium.launch({executablePath:chrome,headless:true,chromiumSandbox:true,ignoreHTTPSErrors:false,
    args:['--disable-background-networking','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  t.after(()=>browser.close());
  const context=await browser.newContext();
  await context.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
  const page=await context.newPage();
  const open=async query=>{
    await page.goto(base+'/'+query);
    const frame=page.frameLocator('iframe[title="screencast panel"]');
    await frame.getByRole('button',{name:'Start browser pairing'}).waitFor();
    assert.equal(await page.evaluate(()=>window.fixture.running),true,'SDK returns global session running');
    const realFrame=page.frames().find(f=>f.url()==='about:srcdoc');
    assert.ok(realFrame);
    assert.deepEqual(await realFrame.evaluate(()=>({secure:isSecureContext,subtle:!!globalThis.crypto?.subtle})),{secure:true,subtle:true});
    return frame;
  };
  const pageFrame=await open('');
  await pageFrame.getByLabel('Known .local hostname (optional)').fill('fixture.local');
  await pageFrame.getByRole('button',{name:'Start browser pairing'}).click();
  const oneTime=pageFrame.getByLabel('One-time pairing code');
  const oldError=pageFrame.getByText('launch screencast.0: args is 64 bytes; the goggles take at most 63',{exact:true});
  await oneTime.or(oldError).waitFor();
  assert.equal(await oldError.count(),0,'actual SDK ControlLink must accept this launch (63-byte argument limit)');
  const code=await oneTime.inputValue();
  assert.ok(/^[0-9a-f]{64}$/.test(code),'generated synthetic pairing code has correct shape');
  const expected=createHash('sha256').update(Buffer.from(code,'hex')).digest('base64url');
  const calls=await page.evaluate(()=>window.fixture.launches);
  assert.equal(await page.evaluate(()=>window.fixture.limit),63);
  assert.deepEqual(calls.map(({entry,args,replace,readyTimeoutMs})=>({entry,args,replace,readyTimeoutMs})),[{entry:'screencast.0',args:['--network-ws',expected,'https://szkocot.github.io','fixture.local'],replace:true,readyTimeoutMs:30000}],'actual SDK ControlLink serializes only digest and trusted endpoint fields');
  assert.equal(expected.length,43);
  const oldHexFailure=await page.evaluate(async()=>window.link.launch({entry:'screencast.0',args:['--network-ws','a'.repeat(64),'https://szkocot.github.io']}).then(()=>null,e=>e.message));
  assert.equal(oldHexFailure,'launch screencast.0: args is 64 bytes; the goggles take at most 63');
  assert.equal(await page.evaluate(()=>window.fixture.launches.length),1,'oversized argument never reaches the fake device');

  assert.ok(!JSON.stringify(calls).includes(code),'no secret reaches launch arguments');
  await page.waitForFunction(()=>window.fixture.configReads>=2,null,{timeout:8000});
  assert.ok((await oneTime.inputValue())===code,'pairing code survives launch and recurring panel config polling');
  assert.equal(await pageFrame.getByRole('button',{name:'Start browser pairing'}).isDisabled(),true);
  await pageFrame.getByRole('button',{name:'Hide code (still armed until used or expired)'}).click();
  await oneTime.waitFor({state:'detached'});
  const boundary=await open('?boundary=1');
  const maxOrigin='https://'+'a'.repeat(47)+'.example'; // 63 bytes
  const maxAlias='a'.repeat(57)+'.local';
  await boundary.getByLabel('Viewer origin').fill(maxOrigin);
  await boundary.getByLabel('Known .local hostname (optional)').fill(maxAlias);
  await boundary.getByRole('button',{name:'Start browser pairing'}).click();
  await boundary.getByLabel('One-time pairing code').waitFor();
  const boundaryArgs=await page.evaluate(()=>window.fixture.launches[0].args);
  assert.deepEqual(boundaryArgs.slice(2),[maxOrigin,maxAlias]);
  assert.deepEqual(boundaryArgs.map(x=>Buffer.byteLength(x)),[12,43,63,63]);
  const denied=await open('?busy=1');
  await denied.getByRole('button',{name:'Start browser pairing'}).click();
  await denied.getByText('stop the existing Screen Cast bridge before browser pairing',{exact:true}).waitFor();
  assert.equal(await denied.getByLabel('One-time pairing code').count(),0);
  assert.equal(await denied.getByRole('button',{name:'Start browser pairing'}).isEnabled(),true);
  assert.equal(await page.evaluate(()=>window.fixture.launches.length),1);
  console.log('actual sandboxed SDK panel: secure WebCrypto, running global TG, digest-only native args, visible token survives poll, busy-lock refusal reveals no token');
});
