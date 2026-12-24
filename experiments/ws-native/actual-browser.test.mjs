// SPDX-License-Identifier: AGPL-3.0-or-later
// Explicit Linux fake-source + browser integration. No physical device or external network traffic.
import assert from 'node:assert/strict';
import test from 'node:test';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createHash,randomBytes} from 'node:crypto';
import {connect,createServer} from 'node:net';
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from '../ws-host/node_modules/playwright-core/index.mjs';

const here=dirname(fileURLToPath(import.meta.url)), mod=resolve(here,'../..');
const viewer=process.env.VIEWER_DIR, browserBin=process.env.CHROME_BIN;
const sdk=process.env.TG_SDK_ROOT;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const origin='https://szkocot.github.io', app=origin+'/tinkerglass-screencast-viewer/';
const host='fixture.local';
const mime={html:'text/html',mjs:'text/javascript',js:'text/javascript',css:'text/css',png:'image/png',webmanifest:'application/manifest+json'};
async function until(check,why,ms=8000){
  const end=Date.now()+ms;while(Date.now()<end){if(await check())return;await delay(30);}
  throw Error(why);
}
function syntheticFixture(){
  const raw=execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=lime:s=1920x1080:r=30',
    '-frames:v','30','-pix_fmt','yuv420p','-c:v','libx264','-threads','2','-preset','ultrafast','-tune','zerolatency',
    '-x264-params','aud=1:keyint=10:min-keyint=10:scenecut=0:bframes=0:repeat-headers=1','-f','h264','pipe:1'],{timeout:15000,maxBuffer:2**21});
  const aud=[];
  for(let i=0;i+3<raw.length;i++){
    if(raw[i]||raw[i+1])continue;
    const prefix=raw[i+2]===1?3:(raw[i+2]===0&&raw[i+3]===1?4:0);
    if(prefix){if((raw[i+prefix]&31)===9)aud.push(i);i+=prefix-1;}
  }
  assert.equal(aud.length,30);
  return Buffer.concat(aud.flatMap((start,i)=>{const unit=raw.subarray(start,aud[i+1]??raw.length);const len=Buffer.alloc(4);len.writeUInt32BE(unit.length);return [len,unit];}));
}

test('actual Linux WS supervisor and unmodified paired viewer render synthetic H.264 through an explicit loopback hostname', {
  timeout:60000,skip:process.platform!=='linux'||!sdk||!viewer||!browserBin,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'tg-native-browser-'));
  let bridge,browser,exited;
  t.after(async()=>{
    await browser?.close();
    if(bridge && bridge.exitCode===null && bridge.signalCode===null)bridge.kill();
    await exited;
    await rm(dir,{recursive:true,force:true});
  });
  const bin=join(dir,'bridge'), manifest=JSON.parse(await readFile(join(mod,'mod.json'),'utf8')).build.bins.screencast_bridge;
  const includes=manifest.include.flatMap(d=>['-I',join(mod,d)]);
  const sources=manifest.src.filter(s=>s.startsWith('bridge/ws/')).map(s=>join(mod,s));
  execFileSync('cc',['-O1','-Wall','-Wextra','-Werror','-std=gnu11','-pthread','-I',join(mod,'bridge'),'-I',join(sdk,'device/sdk'),...manifest.cflags,...includes,
    '-o',bin,join(mod,'test/bridge_test.c'),join(mod,'bridge/net.c'),join(mod,'bridge/net_ask.c'),...sources]);
  const raw=await new Promise((ok,no)=>{const s=createServer().listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>ok(p));});s.on('error',no);});
  const run=join(dir,'run'),net=join(run,'network'),conf=join(dir,'screencast.conf'),fixture=join(dir,'silent-annex-b.fixture');
  await mkdir(net,{recursive:true});
  await writeFile(conf,'port='+raw+'\ndiscovery=0\n');
  await writeFile(fixture,syntheticFixture());
  const network=join(dir,'network.sh');
  await writeFile(network,"#!/bin/sh\n[ \"$1\" = status ] || exit 1\nprintf 'state=up\\ninterface=lo\\naddress=127.0.0.1\\nlink=wifi\\nmode=hotspot\\npid=22\\nstart=33\\nconfigured=hotspot\\n'\n",{mode:0o700});
  const token=randomBytes(32), digest=createHash('sha256').update(token).digest('base64url');
  bridge=spawn(bin,['--serve','--network-ws',digest,origin,host],{env:{...process.env,TG_RUN_DIR:run,TG_RUN_ROOT:run,TG_CONFIG_FILE:conf,TG_NETWORK_BIN:network,TG_LAUNCHED_BY:'request',TG_TEST_WS_SYNTHETIC_AU_FILE:fixture},stdio:'ignore'});
  exited=once(bridge,'exit');
  const log=async()=>readFile(join(run,'bridge.log'),'utf8').catch(()=> '');
  await until(async()=>!!(await readFile(join(run,'ready'),'utf8').catch(()=>'')),'candidate not ready');
  console.log("actual Linux fake-source bridge ready; launching browser");
  const localNoProxy=[process.env.NO_PROXY||process.env.no_proxy||"",host,"127.0.0.1"].filter(Boolean).join(",");
  browser=await chromium.launch({executablePath:browserBin,headless:true,timeout:10000,chromiumSandbox:true,
    env:{...process.env,NO_PROXY:localNoProxy,no_proxy:localNoProxy},
    args:['--disable-background-networking','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP fixture.local 127.0.0.1, MAP * ~NOTFOUND']});
  console.log("browser launched: "+browser.version());
  const context=await browser.newContext({serviceWorkers:'block'});
  let bridgeRequests=0,unexpected=0;
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin==='http://127.0.0.1:47802'){bridgeRequests++;return route.abort();}
    if(url.origin!==origin||!url.pathname.startsWith('/tinkerglass-screencast-viewer/')){unexpected++;return route.abort();}
    const leaf=url.pathname.slice('/tinkerglass-screencast-viewer/'.length)||'index.html';
    if(!/^[a-zA-Z0-9._-]+$/.test(leaf))return route.abort();
    const body=await readFile(join(viewer,'web',leaf)).catch(()=>null);
    if(!body)return route.fulfill({status:404,body:''});
    return route.fulfill({contentType:mime[leaf.split('.').at(-1)]||'application/octet-stream',body});
  });
  const page=await context.newPage(), cdp=await context.newCDPSession(page);
  page.setDefaultTimeout(10000);
  let wsCount=0, pairs=0,hellos=0,quits=0,infos=0,frames=0;
  const tag=p=>Buffer.isBuffer(p)&&p.length>=8?p.toString('ascii',4,8):'';
  page.on('websocket',ws=>{
    assert.equal(ws.url(),'ws://fixture.local:47803/v1/cast');wsCount++;
    ws.on('socketerror',error=>console.log('WS error: '+error));
    ws.on('framesent',({payload})=>{switch(tag(payload)){case 'PAIR':pairs++;break;case 'HELO':hellos++;break;case 'QUIT':quits++;break;}});
    ws.on('framereceived',({payload})=>{switch(tag(payload)){case 'INFO':infos++;break;case 'FRAM':frames++;break;}});
  });
  await page.goto(app);
  console.log('viewer exact files loaded in isolated origin');
  assert.equal(await page.evaluate(()=>isSecureContext),true);
  const {targetInfo}=await cdp.send('Target.getTargetInfo');
  const permission=async setting=>{
    await cdp.send('Browser.setPermission',{permission:{name:'local-network'},setting,origin,browserContextId:targetInfo.browserContextId});
    assert.equal(await page.evaluate(async()=> (await navigator.permissions.query({name:'local-network'})).state),setting);
  };
  const connectViewer=async()=>{await page.locator('#auto-open').click();await page.locator('#auto-address').fill(host);await page.locator('#pair-code').fill(token.toString('hex'));await page.locator('#auto-connect').click();};
  await permission('denied');await connectViewer();
  await page.waitForFunction(()=>document.querySelector('.viewport-placeholder')?.textContent.includes('permission denied'));
  assert.equal(wsCount,0);assert.ok(!(await log()).includes('PC connected'));
  console.log('permission denial passed');
  await page.locator('.remove').click();await permission('granted');
  // The explicitly mapped alias resolves to loopback in this test, so grant
  // that separate browser permission in the same disposable context if supported.
  try {
    await cdp.send('Browser.setPermission',{permission:{name:'loopback-network'},setting:'granted',origin,browserContextId:targetInfo.browserContextId});
    console.log('explicit fixture loopback permission: '+await page.evaluate(async()=> (await navigator.permissions.query({name:'loopback-network'})).state));
  } catch(e) { console.log('separate loopback permission unavailable: '+e.message); }
  await connectViewer();
  console.log('paired attempt opened');
  await page.waitForFunction(()=>{
    const c=document.querySelector('.tile canvas');if(!c||c.hidden||c.width!==1920||c.height!==1080)return false;
    const [r,g,b]=c.getContext('2d').getImageData(960,540,1,1).data;return g>200&&r<50&&b<50;
  },null,{timeout:15000}).catch(async e=>{
    console.log('viewer state: '+await page.locator('.status').textContent());
    console.log('WS counts: '+JSON.stringify({wsCount,pairs,hellos,quits,infos,frames}));
    console.log('fixture log: '+await log());
    throw e;
  });
  assert.equal(await page.locator('#pair-code').inputValue(),'');
  assert.equal(await page.evaluate(code=>Object.values(localStorage).some(x=>x.includes(code)),token.toString('hex')),false);
  assert.equal(wsCount,1);assert.equal(pairs,1);assert.equal(hellos,1);assert.equal(infos,1);assert.ok(frames>0);
  await page.locator('.remove').click();
  await until(()=>quits===1,'viewer did not send QUIT',3000);
  await until(async()=>/session ended:/.test(await log()) && /session process \d+ exited with 0/.test(await log()),'actual source/worker child not reaped').catch(async e=>{console.log('fixture teardown log: '+await log());throw e;});
  // The actual viewer closes immediately after sending QUIT. Test release by
  // opening a fresh legacy TCP session, not by requiring one particular end reason.
  const legacy=connect(raw,'127.0.0.1');
  try {
    await once(legacy,'connect');
    const helo=Buffer.alloc(28);helo.writeUInt32BE(24);helo.write('HELO',4);helo.writeUInt32BE(5,8);helo.writeUInt32BE(123,12);helo.writeUInt32BE(1,16);legacy.write(helo);
    let bytes=Buffer.alloc(0),frame=false;
    legacy.on('data',part=>{
      bytes=Buffer.concat([bytes,part]);
      while(bytes.length>=8&&bytes.length>=4+bytes.readUInt32BE()){
        const end=4+bytes.readUInt32BE();
        if(bytes.toString('ascii',4,8)==='FRAM')frame=true;
        bytes=bytes.subarray(end);
      }
    });
    await until(()=>frame,'legacy TCP caster was not released after browser close',3000);
  } finally {legacy.destroy();}
  assert.equal(bridgeRequests,0);assert.equal(unexpected,0);
  assert.ok(!(await log()).includes(token.toString('hex')));
  token.fill(0);
  console.log('actual Linux candidate → '+browser.version()+': exact paired viewer, 1920×1080 green synthetic video, PAIR/HELO/QUIT, permission denial, no bridge; loopback-only browser resolver mapping (not mDNS)');
});
