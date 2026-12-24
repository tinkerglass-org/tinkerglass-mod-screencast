// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import WebSocket from 'ws';
import { startFixture, PROTOCOL } from './host-fixture.mjs';

async function setup(t) {
  const f = await startFixture();
  t.after(() => f.stop());
  return f;
}
const open = (f, overrides = {}) => new WebSocket(f.url, PROTOCOL, {origin:f.origin, ...overrides});
const helo = Buffer.from('0000001848454c4f00000005decafbad000000010000000000000000','hex');

test('only the exact host, origin, path and subprotocol get an upgrade', async t => {
  const f = await setup(t);
  for (const [url, protocol, options] of [
    [f.url, PROTOCOL, {origin:'https://example.invalid'}],
    [f.url, PROTOCOL, {}],
    [f.url, PROTOCOL, {origin:f.origin, headers:{Host:'example.invalid'}}],
    [f.url + '/other', PROTOCOL, {origin:f.origin}],
    [f.url, 'unknown', {origin:f.origin}],
  ]) {
    const client = new WebSocket(url, protocol, options);
    const [err] = await once(client,'error');
    assert.match(err.message,/403/);
  }
  assert.equal(f.stats.sessions,0);
});

test('one slot; bounded binary commands; disconnect releases the slot', async t => {
  const f = await setup(t);
  const a = open(f);
  await once(a,'open');
  const [busy] = await once(open(f), 'error');
  assert.match(busy.message,/503/);
  a.send('text');
  assert.equal((await once(a,'close'))[0],1003);
  const b = open(f);
  await once(b,'open');
  b.send(Buffer.alloc(29));
  assert.equal((await once(b,'close'))[0],1009);
  const c = open(f);
  await once(c,'open');
  const wrongFormat = Buffer.from(helo);
  wrongFormat.writeUInt32BE(2,16);
  c.send(wrongFormat);
  assert.equal((await once(c,'close'))[0],1008);
  assert.equal(f.stats.starts,0);
});

test('Chrome decodes six synthetic I/P pictures over WebSocket with the upstream v5 Reader', {timeout:30000}, async t => {
  const f = await setup(t);
  const browser = await chromium.launch({
    ...(process.env.CHROME_BIN ? {executablePath:process.env.CHROME_BIN} : {channel:'chrome'}),
    chromiumSandbox: true, headless: true,
    args:['--disable-background-networking','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(f.origin + '/');
  const result = await page.evaluate(async ({url,protocol}) => {
    const {Reader,hello,newNonce,ping,quit} = await import('/wire.mjs');
    const ws = new WebSocket(url,protocol); ws.binaryType = 'arraybuffer';
    const nonce = newNonce(), wire = new Reader(nonce);
    const frames = [], timestamps = [], sequence = [], keys = [], infos = [];
    let pong, stat, done, decoder, timer;
    await new Promise((resolve,reject) => {
      const fail = err => { ws.close(); reject(err); };
      timer = setTimeout(()=>fail(Error('WebSocket/WebCodecs session timeout')),8000);
      ws.onerror = () => fail(Error('WebSocket failed'));
      ws.onopen = () => ws.send(hello(nonce,{format:'h264'}));
      ws.onmessage = async e => { try {
        for (const record of wire.push(new Uint8Array(e.data))) {
          if (record.type === 'info') {
            infos.push(record.info);
            ws.send(ping(123456));
          }
          if (record.type === 'pong') pong = record.pcUs;
          if (record.type === 'frame') {
            const nals = Array.from(record.data).flatMap((b,i,a) =>
              b === 1 && i >= 2 && a[i-1] === 0 && a[i-2] === 0 ? [i+1] : []);
            const key = nals.some(i=>(record.data[i]&31)===5);
            if (!decoder) {
              const sps = nals.find(i=>(record.data[i]&31)===7);
              if (!key || sps == null) throw Error('missing initial IDR/SPS');
              const codec = 'avc1.' + [...record.data.slice(sps+1,sps+4)].map(b=>b.toString(16).padStart(2,'0')).join('');
              decoder = new VideoDecoder({error:fail,output:frame=>{
                try {
                  const ctx=new OffscreenCanvas(320,180).getContext('2d',{willReadFrequently:true});
                  ctx.drawImage(frame,0,0);
                  const [r,g,b] = ctx.getImageData(32,24,1,1).data;
                  frames.push([frame.displayWidth,frame.displayHeight,r,g,b]);
                  timestamps.push(frame.timestamp);
                } finally {frame.close();}
              }});
              decoder.configure({codec,optimizeForLatency:true});
            }
            keys.push(key); sequence.push(record.seq);
            decoder.decode(new EncodedVideoChunk({type:key?'key':'delta',timestamp:record.ptsUs,data:record.data}));
          }
          if (record.type === 'stat') {stat=record.stat.sent; await decoder.flush(); ws.send(quit());}
          if (record.type === 'done') done=record.reason;
        }
      } catch (e) { fail(e); }};
      ws.onclose = e => e.code === 1000 && done ? resolve() : reject(Error('Unexpected close: '+e.code));
    }).finally(()=>{clearTimeout(timer); if(decoder?.state!=='closed') decoder?.close();});
    return {frames,timestamps,sequence,keys,infos,pong,stat,done};
  }, {url:f.url,protocol:PROTOCOL});
  assert.deepEqual(result.infos,[{version:5,w:320,h:180,fps:10,pixfmt:1}]);
  assert.equal(result.pong,123456);
  assert.equal(result.stat,6); assert.equal(result.done,'fixture complete');
  assert.deepEqual(result.sequence,[0,1,2,3,4,5]);
  assert.deepEqual(result.keys,[true,false,false,true,false,false]);
  assert.deepEqual(result.timestamps,[0,100000,200000,300000,400000,500000]);
  assert.equal(result.frames.length,6);
  for(const [w,h,r,g,b] of result.frames) { assert.deepEqual([w,h],[320,180]); assert.ok(g>200 && r<50 && b<50); }
  assert.deepEqual(f.stats,{sessions:1,starts:1,quits:1});
  console.log('Chrome '+browser.version()+': 6/6 green 320x180 frames, I/P/I cadence, nonce, PONG, STAT, QUIT and DONE');
});
