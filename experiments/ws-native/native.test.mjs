// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'node:net';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
const require=createRequire(new URL('../ws-host/package.json',import.meta.url));
const WebSocket=require('ws');
const { chromium }=require('playwright-core');
const bin=process.env.NATIVE_WS_BIN||fileURLToPath(new URL('./build/native_ws',import.meta.url));
const origin='https://viewer.example';
const tmp=await mkdtemp(join(tmpdir(),'tg-native-test-'));
after(()=>rm(tmp,{force:true,recursive:true}));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label,ms=5000) {
  const end=Date.now()+ms;
  do {const v=fn();if(v)return v;await sleep(10);}while(Date.now()<end);
  throw Error('Timed out: '+label);
}
function nums(...v){
  const b=Buffer.alloc(v.length*4);v.forEach((x,i)=>b.writeUInt32BE(x,i*4));return b;
}
function record(tag,...body){const data=Buffer.concat([Buffer.from(tag),...body]);return Buffer.concat([nums(data.length),data]);}
const makeHelo=(nonce=42)=>record('HELO',nums(5,nonce,1,0,0));
const synthetic=execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=lime:s=320x180:r=10',
  '-frames:v','6','-pix_fmt','yuv420p','-c:v','libx264','-threads','2','-preset','ultrafast','-tune','zerolatency',
  '-x264-params','aud=1:keyint=3:min-keyint=3:scenecut=0:bframes=0:repeat-headers=1','-f','h264','pipe:1'],{timeout:5000,maxBuffer:1048576});
const delimiters=[];
for(let i=0;i+3<synthetic.length;i++){
  if(synthetic[i]||synthetic[i+1])continue;
  const prefix=synthetic[i+2]===1?3:(synthetic[i+2]===0&&synthetic[i+3]===1?4:0);
  if(prefix){if((synthetic[i+prefix]&31)===9)delimiters.push(i);i+=prefix-1;}
}
assert.equal(delimiters.length,6);
assert.equal(delimiters[0],0);
const frames=delimiters.map((start,i)=>synthetic.subarray(start,delimiters[i+1]??synthetic.length));
const fixture=join(tmp,'synthetic.h264.fixture');
await writeFile(fixture,Buffer.concat(frames.flatMap(f=>[nums(f.length),f])));
async function setup(t,args=[],allowedOrigin=origin) {
  const proc=spawn(bin,['--loopback-experiment',fixture,'--origin',allowedOrigin,...args],{stdio:['ignore','pipe','pipe']});
  let buffer='',secret,port,logs=[],stderr='';
  proc.stderr.on('data',b=>{stderr+=b.toString();});
  proc.stdout.on('data',b=>{
    buffer+=b.toString();for(let i;(i=buffer.indexOf('\n'))!==-1;){
      const line=buffer.slice(0,i);buffer=buffer.slice(i+1);
      const m=/^READY (\d+) ([0-9a-f]{64})$/.exec(line);
      if(m){port=Number(m[1]);secret=Buffer.from(m[2],'hex');}
      else logs.push(line);
    }
  });
  const result=new Promise((ok,fail)=>{proc.once('error',fail);proc.once('exit',(code,signal)=>ok({code,signal}));});
  let stopped=false;
  async function stop(){
    if(stopped)return;stopped=true;
    if(proc.exitCode===null&&proc.signalCode===null)proc.kill('SIGTERM');
    let timer;const outcome=await Promise.race([result,new Promise((_,no)=>{timer=setTimeout(()=>{proc.kill('SIGKILL');no(Error('Native host cleanup timed out'));},2000);})]).finally(()=>clearTimeout(timer));
    assert.deepEqual(outcome,{code:0,signal:null},stderr);
    assert.doesNotMatch(stderr,/AddressSanitizer|UndefinedBehaviorSanitizer|runtime error:/);
    assert.ok(logs.includes('STOP owner='+(args.includes('--fake-tcp-busy')?'1':'0')),'caster leaked at shutdown');
  }
  t.after(stop);
  await until(()=>port||proc.exitCode!==null,'native host ready');
  assert.ok(port,'native host failed: '+stderr);
  return {port,secret,url:'ws://127.0.0.1:'+port+'/v1/cast',logs,stop};
}
async function client(t,f,opts={}) {
  const ws=new WebSocket(opts.url??f.url,opts.protocol??'tg-screencast.v5',{origin,...opts});
  t.after(()=>ws.terminate());
  const messages=[];let close;
  ws.on('message',b=>messages.push(Buffer.from(b)));
  ws.on('close',code=>{close=code;});ws.on('error',()=>{});
  await once(ws,'open');
  return {ws,messages,closed:()=>close,next:async(tag)=>await until(()=>messages.find(m=>m.toString('ascii',4,8)===tag),tag),closeCode:()=>until(()=>close,'ws close')};
}
async function pair(c,f){c.ws.send(record('PAIR',f.secret));assert.equal((await c.next('PAOK')).length,8);}
async function stream(c,f){await pair(c,f);c.ws.send(makeHelo());const data=await c.next('INFO');assert.equal(data.readUInt32BE(12),42);assert.equal(data.readUInt32BE(16),320);}
async function raw(t,f,options={}) {
  const sock=createConnection({host:'127.0.0.1',port:f.port});
  t.after(()=>sock.destroy());
  let pending=Buffer.alloc(0),closed=false;
  sock.on('data',b=>{pending=Buffer.concat([pending,b]);});sock.on('end',()=>{closed=true;});sock.on('close',()=>{closed=true;});sock.on('error',()=>{closed=true;});
  await once(sock,'connect');
  const req=options.request??('GET /v1/cast HTTP/1.1\r\nHost: 127.0.0.1:'+f.port+'\r\nOrigin: '+origin+
    '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: '+randomBytes(16).toString('base64')+
    '\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: tg-screencast.v5\r\n\r\n');
  sock.write(req);
  if(options.incomplete)return {sock,closed:()=>until(()=>closed,'raw socket closed',4000)};
  const at=await until(()=>{const n=pending.indexOf('\r\n\r\n');return n>=0?n+4:0;},'HTTP headers');
  const header=pending.subarray(0,at).toString();pending=pending.subarray(at);
  async function next() {
    return await until(()=>{
      if(pending.length<2)return null;
      let n=pending[1]&127, offset=2;if(pending[1]&128)throw Error('server incorrectly masked frame');
      if(n===126){if(pending.length<4)return null;n=pending.readUInt16BE(2);offset=4;}
      else if(n===127){if(pending.length<10)return null;n=Number(pending.readBigUInt64BE(2));offset=10;}
      if(pending.length<offset+n)return null;
      const frame={opcode:pending[0]&15,payload:pending.subarray(offset,offset+n)};
      pending=pending.subarray(offset+n);return frame;
    },'raw server frame');
  }
  return {sock,header,next,closed:()=>until(()=>closed,'raw close',4000)};
}
function wsFrame(op,payload=Buffer.alloc(0),{fin=true,mask=true}={}){
  const head=payload.length<126?Buffer.from([(fin?0x80:0)|op,(mask?0x80:0)|payload.length]):Buffer.from([(fin?0x80:0)|op,(mask?0x80:0)|126,payload.length>>8,payload.length&255]);
  if(!mask)return Buffer.concat([head,payload]);
  const key=Buffer.from([1,2,3,4]),data=Buffer.from(payload);
  for(let i=0;i<data.length;i++)data[i]^=key[i%4];return Buffer.concat([head,key,data]);
}
const closeStatus=async r=>{const f=await r.next();assert.equal(f.opcode,8);return f.payload.length>=2?f.payload.readUInt16BE(0):0;};
// The lower-level wslay frame parser can close malformed control frames with
// an empty close body. That still fails closed and never reaches the app.
async function malformedControlRejected(r){
  const f=await Promise.race([r.next(),r.closed().then(()=>null)]);
  if(f){assert.equal(f.opcode,8);assert.ok(f.payload.length===0||(f.payload.length>=2&&f.payload.readUInt16BE(0)===1002));}
}

test('explicit opt-in is necessary; no listening by default',()=>{
  let exit=0;try{execFileSync(bin,[],{stdio:'ignore'});}catch(e){exit=e.status;}assert.equal(exit,2);
});
test('HTTP Host, Origin, path, subprotocol and duplicate headers fail closed',async t=>{
  const f=await setup(t);
  for(const [url,host,orig,protocol] of [
    [f.url,'fake.local',origin,'tg-screencast.v5'],[f.url,undefined,'https://other.example','tg-screencast.v5'],
    [f.url,undefined,undefined,'tg-screencast.v5'],[f.url+'/other',undefined,origin,'tg-screencast.v5'],
    [f.url,undefined,origin,'unknown']]){
    const a=new WebSocket(url,protocol,{origin:orig,headers:host?{Host:host}:undefined});
    assert.match((await once(a,'error'))[0].message,/403/);
  }
  const r=await raw(t,f,{request:'GET /v1/cast HTTP/1.1\r\nHost: 127.0.0.1:'+f.port+'\r\nHost: other.local\r\nOrigin: '+origin+
    '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: '+randomBytes(16).toString('base64')+
    '\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: tg-screencast.v5\r\n\r\n'});
  assert.match(r.header,/403/);assert.ok(!f.logs.some(x=>x.startsWith('CLAIM')));
  const c=await client(t,f);await pair(c,f);
});
test('PAIR → v5 INFO → FRAM, PING/PONG, QUIT/DONE, release, token replay refused',async t=>{
  const f=await setup(t),c=await client(t,f);await stream(c,f);
  const frame=await c.next('FRAM');assert.deepEqual(frame.subarray(20),frames[0]);
  c.ws.send(record('PING',nums(0,123456)));
  assert.equal((await c.next('PONG')).readBigUInt64BE(8),123456n);
  c.ws.send(record('QUIT'));assert.match((await c.next('DONE')).toString('utf8',8),/client quit/);
  assert.equal(await c.closeCode(),1000);
  await until(()=>f.logs.some(l=>l.includes('owner=0')),'release');
  const replay=await client(t,f);replay.ws.send(record('PAIR',f.secret));assert.equal(await replay.closeCode(),1008);
});
test('expired pairing and wrong pairing do not claim caster',async t=>{
  const f=await setup(t,['--pair-ms','150']);await sleep(250);
  const c=await client(t,f);c.ws.send(record('PAIR',f.secret));assert.equal(await c.closeCode(),1008);
  assert.ok(!f.logs.some(x=>x.startsWith('CLAIM')));
  const f2=await setup(t),bad=await client(t,f2);
  bad.ws.send(record('PAIR',Buffer.alloc(32)));assert.equal(await bad.closeCode(),1008);
  const good=await client(t,f2);await stream(good,f2);
});
test('unmasked client data is rejected before token consumption',async t=>{
  const f=await setup(t),r=await raw(t,f);
  assert.match(r.header,/101/);
  r.sock.write(wsFrame(2,record('PAIR',f.secret),{mask:false}));
  assert.equal(await closeStatus(r),1002);
  const c=await client(t,f);await pair(c,f);
});
test('valid fragmented binary PAIR + interleaved control ping, malformed continuation/fragmented control rejected',async t=>{
  const f=await setup(t),r=await raw(t,f),p=record('PAIR',f.secret);
  r.sock.write(Buffer.concat([wsFrame(2,p.subarray(0,12),{fin:false}),wsFrame(9,Buffer.from('abc')),wsFrame(0,p.subarray(12))]));
  const got=[await r.next(),await r.next()];
  assert.ok(got.some(x=>x.opcode===10&&x.payload.toString()==='abc'));
  assert.ok(got.some(x=>x.opcode===2&&x.payload.toString('ascii',4,8)==='PAOK'));
  const r2=await raw(t,f);r2.sock.write(wsFrame(0,Buffer.from('x')));assert.equal(await closeStatus(r2),1002);
  const r3=await raw(t,f);r3.sock.write(wsFrame(9,Buffer.from('x'),{fin:false}));await malformedControlRejected(r3);
});
test('oversized message, aggregate fragments, oversized control and text rejected',async t=>{
  const f=await setup(t);
  const r=await raw(t,f);r.sock.write(wsFrame(2,Buffer.alloc(126)));assert.equal(await closeStatus(r),1009);
  const r2=await raw(t,f);r2.sock.write(Buffer.concat([wsFrame(2,Buffer.alloc(70),{fin:false}),wsFrame(0,Buffer.alloc(70))]));assert.equal(await closeStatus(r2),1009);
  const r3=await raw(t,f);r3.sock.write(wsFrame(9,Buffer.alloc(126)));await malformedControlRejected(r3);
  const c=await client(t,f);c.ws.send('text');assert.equal(await c.closeCode(),1008);
});
test('header and unauthenticated session deadlines bound idle connections',async t=>{
  const f=await setup(t);
  const incomplete=await raw(t,f,{request:'GET /v1/cast HTTP/1.1\r\nHost: ',incomplete:true});
  const c=await client(t,f);
  assert.equal(await c.closeCode(),1008);
  await incomplete.closed();
  assert.ok(!f.logs.some(x=>x.startsWith('CLAIM')));
});
test('fake existing raw TCP reservation blocks WS and remains owned',async t=>{
  const f=await setup(t,['--fake-tcp-busy']),c=await client(t,f);
  await pair(c,f);c.ws.send(makeHelo());
  assert.match((await c.next('DONE')).toString('utf8',8),/caster busy/);
  await c.closeCode();assert.ok(!f.logs.some(x=>x.startsWith('CLAIM')));
});
test('abrupt disconnect releases the single caster',async t=>{
  const f=await setup(t),c=await client(t,f);await stream(c,f);
  await c.next('FRAM');c.ws.terminate();
  await until(()=>f.logs.some(l=>l.startsWith('RELEASE')),'release on abort');
});
test('stall watchdog and absolute session deadline terminate and release caster',async t=>{
  const f=await setup(t,['--stall-after-info']),c=await client(t,f);await stream(c,f);await c.next('FRAM');
  await c.closeCode();await until(()=>f.logs.some(l=>l.startsWith('STALL')),'stall');await until(()=>f.logs.some(l=>l.startsWith('RELEASE')),'release');
  const f2=await setup(t,['--session-ms','500']),c2=await client(t,f2);await stream(c2,f2);
  assert.match((await c2.next('DONE')).toString('utf8',8),/time limit/);assert.equal(await c2.closeCode(),1000);
});

test('pairing is atomic one-use across competing clients and HELO before PAIR is refused',async t=>{
  const f=await setup(t);
  const unpaired=await client(t,f);unpaired.ws.send(makeHelo());assert.equal(await unpaired.closeCode(),1008);
  assert.ok(!f.logs.some(l=>l.startsWith('CLAIM')));
  const a=await client(t,f),b=await client(t,f);
  a.ws.send(record('PAIR',f.secret));b.ws.send(record('PAIR',f.secret));
  await until(()=>a.messages.some(m=>m.toString('ascii',4,8)==='PAOK')||b.messages.some(m=>m.toString('ascii',4,8)==='PAOK'),'one winner');
  const winner=a.messages.some(m=>m.toString('ascii',4,8)==='PAOK')?a:b,loser=winner===a?b:a;
  assert.equal(await loser.closeCode(),1008);
  winner.ws.send(makeHelo());await winner.next('INFO');assert.equal(f.logs.filter(l=>l.startsWith('CLAIM')).length,1);
});
test('failed pairing attempt limit invalidates the unused token',async t=>{
  const f=await setup(t);
  for(let i=0;i<3;i++){const c=await client(t,f);c.ws.send(record('PAIR',Buffer.alloc(32,i+1)));assert.equal(await c.closeCode(),1008);}
  const c=await client(t,f);c.ws.send(record('PAIR',f.secret));assert.equal(await c.closeCode(),1008);
  assert.ok(!f.logs.some(x=>x.startsWith('CLAIM')));
});
test('HTTP cap and four pending connection slots bound pre-upgrade resources',async t=>{
  const f=await setup(t);
  const r=await raw(t,f,{request:'GET /v1/cast HTTP/1.1\r\nX-Large: '+'x'.repeat(5000)+'\r\n\r\n'});
  assert.match(r.header,/403/);
  const pending=[];
  for(let i=0;i<4;i++)pending.push(await raw(t,f,{request:'GET ',incomplete:true}));
  // A fifth socket from this same loopback peer must be closed without a session.
  const fifth=createConnection({host:'127.0.0.1',port:f.port});t.after(()=>fifth.destroy());
  let closed=false;fifth.on('close',()=>closed=true);fifth.on('error',()=>closed=true);
  await until(()=>closed,'fifth connection rejected',1500);
  await Promise.all(pending.map(r=>r.closed()));
  assert.ok(!f.logs.some(l=>l.startsWith('CLAIM')));
});
test('RSV misuse and control ping queue burst fail closed without taking ownership',async t=>{
  const f=await setup(t);
  const r=await raw(t,f),bad=wsFrame(2,record('PAIR',f.secret));bad[0]|=0x40;
  r.sock.write(bad);assert.equal(await closeStatus(r),1002);
  const r2=await raw(t,f);
  r2.sock.write(Buffer.concat(Array.from({length:30},()=>wsFrame(9))));
  await r2.closed();
  await until(()=>f.logs.some(l=>l.startsWith('QUEUE')),'control queue cap');
  assert.ok(!f.logs.some(l=>l.startsWith('CLAIM')));
  const c=await client(t,f);await stream(c,f);
});
test('stopping host cancels an active session and releases only its reservation',async t=>{
  const f=await setup(t),c=await client(t,f);await stream(c,f);await c.next('FRAM');
  await f.stop();assert.ok(f.logs.some(l=>l.startsWith('RELEASE')));
});

test('native binary → Chromium real v5 Reader and six synthetic H.264 frames', {timeout:30000}, async t=>{
  const js=stripTypeScriptTypes(await readFile(new URL('../../web/wire.ts',import.meta.url),'utf8'),{mode:'strip'});
  const server=createServer((req,res)=>{
    if(req.url==='/')res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><meta charset=utf-8><title>native host fixture</title><script type=importmap>{"imports":{"#tg/panel":"/limits.mjs"}}</script>');
    else if(req.url==='/wire.mjs')res.writeHead(200,{'Content-Type':'text/javascript'}).end(js);
    else if(req.url==='/limits.mjs')res.writeHead(200,{'Content-Type':'text/javascript'}).end('export const panelLimits={screencastRecordBytes:1048576};');
    else res.writeHead(404).end();
  });
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  t.after(async()=>{server.closeAllConnections();await new Promise(ok=>server.close(ok));});
  const site='http://127.0.0.1:'+server.address().port,f=await setup(t,[],site);
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,chromiumSandbox:true,
    args:['--disable-background-networking','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  t.after(()=>browser.close());
  const page=await browser.newPage();await page.goto(site);
  const result=await page.evaluate(async({url,secret})=>{
    const {Reader,hello,newNonce,ping,quit}=await import('/wire.mjs');
    const ws=new WebSocket(url,'tg-screencast.v5');ws.binaryType='arraybuffer';
    const nonce=newNonce(),reader=new Reader(nonce);
    let decoder,paired=false,pong,done,video=[],keys=[],seq=[],flushing=false;
    const timer=setTimeout(()=>ws.close(),7000);
    await new Promise((ok,no)=>{
      const fail=e=>{ws.close();no(e);};
      ws.onerror=()=>fail(Error('WebSocket failure'));
      ws.onopen=()=>{
        const pair=new Uint8Array(40);new DataView(pair.buffer).setUint32(0,36);pair.set(new TextEncoder().encode('PAIR'),4);pair.set(secret,8);ws.send(pair);
      };
      ws.onmessage=async e=>{try{
        const b=new Uint8Array(e.data);
        if(String.fromCharCode(...b.subarray(4,8))==='PAOK'){
          paired=true;ws.send(hello(nonce,{format:'h264'}));return;
        }
        for(const m of reader.push(b)){
          if(m.type==='info')ws.send(ping(1234));
          else if(m.type==='pong')pong=m.pcUs;
          else if(m.type==='frame'&&!flushing){
            const nals=[];for(let i=2;i<m.data.length-1;i++)if(m.data[i]===1&&!m.data[i-1]&&!m.data[i-2])nals.push(i+1);
            const key=nals.some(i=>(m.data[i]&31)===5);
            if(!decoder){
              const sps=nals.find(i=>(m.data[i]&31)===7),codec='avc1.'+[...m.data.slice(sps+1,sps+4)].map(b=>b.toString(16).padStart(2,'0')).join('');
              decoder=new VideoDecoder({error:fail,output:frame=>{
                try{
                  const ctx=new OffscreenCanvas(320,180).getContext('2d',{willReadFrequently:true});ctx.drawImage(frame,0,0);
                  video.push([frame.displayWidth,frame.displayHeight,...ctx.getImageData(160,90,1,1).data.slice(0,3)]);
                }finally{frame.close();}
              }});
              decoder.configure({codec,optimizeForLatency:true});
            }
            seq.push(m.seq);keys.push(key);decoder.decode(new EncodedVideoChunk({type:key?'key':'delta',timestamp:m.ptsUs,data:m.data}));
            if(seq.length===6){flushing=true;await decoder.flush();ws.send(quit());}
          } else if(m.type==='done')done=m.reason;
        }
      }catch(e){fail(e);}};
      ws.onclose=e=>e.code===1000&&done?ok():no(Error('Unexpected close '+e.code));
    }).finally(()=>{clearTimeout(timer);if(decoder?.state!=='closed')decoder?.close();});
    return {paired,pong,done,video,keys,seq};
  },{url:f.url,secret:[...f.secret]});
  assert.equal(result.paired,true);assert.equal(result.pong,1234);assert.match(result.done,/client quit/);
  assert.deepEqual(result.seq,[0,1,2,3,4,5]);assert.deepEqual(result.keys,[true,false,false,true,false,false]);assert.equal(result.video.length,6);
  for(const [w,h,r,g,b] of result.video){assert.deepEqual([w,h],[320,180]);assert.ok(g>200&&r<50&&b<50);}
  console.log('Native C + wslay → '+browser.version()+': 6/6 green synthetic H.264 frames, pairing, v5, QUIT');
});
