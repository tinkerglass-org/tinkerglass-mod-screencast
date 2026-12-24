// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser test against the actual user-owned origin; experimental files are placed only in a
// disposable browser's Cache Storage. Never deploy or change the Pages site or connect to a device.
import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';

const origin='https://szkocot.github.io';
const app=origin+'/tinkerglass-screencast-viewer/';
const viewer=resolve(process.env.VIEWER_DIR || '../../../tinkerglass-viewer-ws-issue3');
const standIn=process.env.STANDIN_ADDRESS;
if(!standIn || !/^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)[0-9.]+:[0-9]+$/.test(standIn))
  throw Error('Explicit address of the separately verified, disposable simulator required; never use goggles.');
const browserBin=process.env.BROWSER_BIN || '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
const files=['index.html','app.mjs','feed.mjs','wire.mjs'];
const digest=b=>createHash('sha256').update(b).digest('hex');

test('Published Pages PWA against separate synthetic 1080p LAN peer', {timeout:90000}, async t=>{
  const profile=await mkdtemp(join(tmpdir(),'tgcast-gate-'));
  let context;
  t.after(async()=>{try{await context?.close();}finally{await rm(profile,{recursive:true,force:true});}});
  context=await chromium.launchPersistentContext(profile, {
    executablePath:browserBin,headless:true,chromiumSandbox:true,
    args:['--disable-background-networking','--disable-component-update','--no-proxy-server'],
  });
  await context.addInitScript(()=>{
    window.__peerStats={frames:0,first:0,last:0};
    const draw=CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage=function(...args){
      const ret=Reflect.apply(draw,this,args);
      if(this.canvas.closest?.('.tile')) {
        const now=performance.now();
        if(!window.__peerStats.frames)window.__peerStats.first=now;
        window.__peerStats.frames++;window.__peerStats.last=now;
      }
      return ret;
    };
  });
  const page=context.pages()[0], cdp=await context.newCDPSession(page);
  await cdp.send('Network.enable');
  let wireFrames=0, payloadBytes=0, gaps=0,lastSeq=null;
  const targetIds=new Set();
  cdp.on('Network.webSocketCreated',e=>{if(e.url==='ws://'+standIn+'/v1/cast')targetIds.add(e.requestId);});
  cdp.on('Network.webSocketFrameReceived',e=>{
    if(!targetIds.has(e.requestId)||e.response.opcode!==2)return;
    const encoded=e.response.payloadData, head=Buffer.from(encoded.slice(0,28),'base64');
    if(head.length<20||head.toString('ascii',4,8)!=='FRAM')return;
    const seq=head.readUInt32BE(16);
    if(lastSeq!==null && seq!==lastSeq+1)gaps++;
    lastSeq=seq;wireFrames++;
    payloadBytes+=head.readUInt32BE(0)-16;
  });
  const info=await cdp.send('Browser.getVersion');console.log('Browser:',info.product,info.userAgent);
  page.on('console',m=>{if(m.type()==='error') console.log('browser:',m.text().slice(0,250));});
  page.on('pageerror',e=>console.log('page error:', e.message));
  // Original site is loaded through real HTTPS, with certificate validation intact.
  const baseline=await page.goto(app,{waitUntil:'domcontentloaded',timeout:25000});
  assert.equal(baseline.status(),200);
  assert.equal(baseline.url(),app);
  console.log('Published Pages resource status:',baseline.status());
  await page.waitForFunction(()=>navigator.serviceWorker.controller && document.querySelector('#offline-status')?.textContent.includes('cached'),null,{timeout:15000});
  // Confirm all changed assets in the PWA shell match the checkout's actual published baseline.
  const baselineHashes=Object.fromEntries(files.map(f=>[f,digest(execFileSync('git',['show','8da0f4c:web/'+f],{cwd:viewer}))]));
  const cachedHashes=await page.evaluate(async({app,files})=>{
    const cache=await caches.open('tinkerglass-shell:'+app+':v0.1.0');
    const result={};
    for(const f of files) {
      const r=await cache.match(app+f);
      if(!r) throw Error('Missing published shell resource: '+f);
      const h=await crypto.subtle.digest('SHA-256',await r.arrayBuffer());
      result[f]=[...new Uint8Array(h)].map(b=>b.toString(16).padStart(2,'0')).join('');
    }
    return result;
  },{app,files});
  assert.deepEqual(cachedHashes,baselineHashes);
  console.log('Confirmed four deployed/cached assets byte-identical to viewer baseline 8da0f4c');
  const replacements=Object.fromEntries(await Promise.all(files.map(async f=>[f,await readFile(join(viewer,'web',f),'utf8')])));
  await page.evaluate(async({app,replacements})=>{
    const cache=await caches.open('tinkerglass-shell:'+app+':v0.1.0');
    for(const [name,body] of Object.entries(replacements)){
      const r=new Response(body,{headers:{'content-type':name.endsWith('.html')?'text/html; charset=utf-8':'text/javascript; charset=utf-8'}});
      if(name==='index.html') await cache.put(app,r.clone());
      await cache.put(app+name,r);
    }
  },{app,replacements});
  // Simulate Pages unavailable but preserve the private LAN, unlike global offline mode.
  let blocked=0;
  await context.route(origin+'/**',route=>{blocked++;return route.abort('internetdisconnected');});
  const restored=await page.reload({waitUntil:'domcontentloaded'});
  assert.ok(restored.fromServiceWorker(),'PWA shell reloaded from actual service worker');
  await page.locator('#direct-open').waitFor();
  const unavailable=await page.evaluate(async u=>{try{await fetch(u,{cache:'no-store'});return false;}catch{return true;}},app+'not-a-cached-file?gate='+Date.now());
  assert.equal(unavailable,true); assert.ok(blocked>0);
  console.log('Pages requests blocked; actual service worker reloaded the local experiment');
  const permission=async()=>{
    try{return await page.evaluate(async()=> (await navigator.permissions.query({name:'local-network'})).state);}catch(e){return 'unsupported: '+e.message;}
  };
  const setPermission=async setting=>cdp.send('Browser.setPermission',{permission:{name:'local-network'},setting,origin});
  console.log('Initial browser local-network permission:',await permission());
  let bridgeRequests=0;
  // Do not touch a bridge that the user's real system might already be running.
  await context.route('http://127.0.0.1:47802/**', route=>{bridgeRequests++;return route.abort();});
  const connect=async()=>{
    await page.locator('#direct-open').click();
    await page.locator('#direct-address').fill(standIn);
    await page.locator('#direct-connect').click();
  };
  try { await setPermission('denied'); } catch(e) { console.log('Cannot set granular permission:',e.message); throw e; }
  assert.equal(await permission(),'denied');
  await connect();
  await page.waitForFunction(()=>document.querySelector('.viewport-placeholder')?.textContent.includes('Direct WebSocket unavailable'),null,{timeout:15000});
  assert.equal(wireFrames,0,'denied request never receives video');
  console.log('Permission DENIED: user-facing error, zero received video');
  assert.equal(bridgeRequests,0,'direct denial must not automatically try the bridge');
  await page.locator('.remove').click();
  await page.locator('#bridge-open').click();
  assert.ok(await page.locator('#bridge').isVisible(),'existing manual bridge fallback remains available');
  await page.locator('#bridge-close').click();
  await setPermission('granted');
  assert.equal(await permission(),'granted');
  await connect();
  await page.waitForFunction(()=>window.__peerStats.frames>=1,null,{timeout:16000});
  const sampleStart=await page.evaluate(()=>({...window.__peerStats}));
  const wireStart=wireFrames, bytesStart=payloadBytes, gapStart=gaps;
  await new Promise(r=>setTimeout(r,12000));
  const decoded=await page.evaluate(()=>({...window.__peerStats}));
  const seconds=(decoded.last-sampleStart.last)/1000;
  const renders=decoded.frames-sampleStart.frames, received=wireFrames-wireStart, bytes=payloadBytes-bytesStart;
  assert.ok(seconds>=10 && seconds<15,'bounded throughput sample duration');
  const metrics={seconds:Number(seconds.toFixed(2)),rendered:renders,received,payloadBytes:bytes,mbps:Number((bytes*8/seconds/1e6).toFixed(2)),
    renderedFps:Number((renders/seconds).toFixed(2)),wireSequenceGaps:gaps-gapStart,appMetrics:await page.locator('.metrics').textContent()};
  assert.ok(renders>=280 && received>=280,'expected sustained near-30 fps video');
  assert.equal(metrics.wireSequenceGaps,0);
  assert.match(await page.locator('.status').textContent(),/1920 × 1080/);
  const c=page.locator('.tile canvas');
  assert.equal(await c.evaluate(e=>e.width),1920);assert.equal(await c.evaluate(e=>e.height),1080);
  console.log('Permission GRANTED with Pages blocked: actual PWA over separate LAN peer');
  console.log('MEASURED '+JSON.stringify(metrics));
  await page.locator('.remove').click();
  assert.equal(bridgeRequests,0);
  console.log('Removed last tile; verify QUIT against simulator statistics.');
});
