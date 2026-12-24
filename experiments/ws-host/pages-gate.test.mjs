// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser test against the actual user-owned origin; experimental files are placed only in a
// disposable browser's Cache Storage. Never deploy or change the Pages site or connect to a device.
import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {startFixture} from './host-fixture.mjs';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';

const origin='https://szkocot.github.io';
const app=origin+'/tinkerglass-screencast-viewer/';
const viewer=resolve(process.env.VIEWER_DIR || '../../../tinkerglass-viewer-ws-issue3');
const browserBin=process.env.BROWSER_BIN || '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
const files=['index.html','app.mjs','feed.mjs','wire.mjs'];
const digest=b=>createHash('sha256').update(b).digest('hex');

test('Published HTTPS PWA + local-only direct transport, local permission and offline cache', {timeout:90000}, async t=>{
  const fixture=await startFixture({publicOrigin:origin,localWifi:true,repeat:true});
  t.after(()=>fixture.stop());
  const profile=await mkdtemp(join(tmpdir(),'tgcast-gate-'));
  let context;
  t.after(async()=>{try{await context?.close();}finally{await rm(profile,{recursive:true,force:true});}});
  context=await chromium.launchPersistentContext(profile, {
    executablePath:browserBin,headless:true,chromiumSandbox:true,
    args:['--disable-background-networking','--disable-component-update','--no-proxy-server'],
  });
  const page=context.pages()[0], cdp=await context.newCDPSession(page);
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
    await page.locator('#direct-address').fill(fixture.address);
    await page.locator('#direct-connect').click();
  };
  try { await setPermission('denied'); } catch(e) { console.log('Cannot set granular permission:',e.message); throw e; }
  assert.equal(await permission(),'denied');
  await connect();
  await page.waitForFunction(()=>document.querySelector('.viewport-placeholder')?.textContent.includes('Direct WebSocket unavailable'),null,{timeout:15000});
  assert.equal(fixture.stats.sessions,0,'denied request never reaches WebSocket upgrade');
  console.log('Permission DENIED: user-facing error, zero accepted WebSocket sessions');
  assert.equal(bridgeRequests,0,'direct denial must not automatically try the bridge');
  await page.locator('.remove').click();
  await page.locator('#bridge-open').click();
  assert.ok(await page.locator('#bridge').isVisible(),'existing manual bridge fallback remains available');
  await page.locator('#bridge-close').click();
  await setPermission('granted');
  assert.equal(await permission(),'granted');
  await connect();
  await page.waitForFunction(()=>{const c=document.querySelector('.tile canvas');if(!c||c.hidden||c.width!==320)return false;const [r,g,b]=c.getContext('2d').getImageData(160,90,1,1).data;return g>200&&r<50&&b<50;},null,{timeout:16000});
  assert.equal(fixture.stats.sessions,1); assert.equal(fixture.stats.starts,1);
  assert.match(await page.locator('.status').textContent(),/320 × 180/);
  console.log('Permission GRANTED with Pages blocked: real PWA displayed synthetic video through native WebSocket; no bridge');
  await page.locator('.remove').click();
  for(let i=0;i<30&&!fixture.stats.quits;i++) await new Promise(r=>setTimeout(r,40));
  assert.equal(fixture.stats.quits,1);
  assert.equal(bridgeRequests,0);
  console.log('Removing last tile sent QUIT; no listener persists beyond the test');
});
