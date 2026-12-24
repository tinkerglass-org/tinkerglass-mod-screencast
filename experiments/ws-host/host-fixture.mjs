// SPDX-License-Identifier: AGPL-3.0-or-later
// Host experiment only: no firmware, hardware, device address argument or outbound socket.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { execFileSync } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { WebSocketServer, WebSocket } from 'ws';

export const PROTOCOL = 'tg-screencast.v5';
const PATH = '/v1/cast', LOOPBACK = '127.0.0.1';
const MAX_QUEUED = 256 * 1024, FPS = 10;
const words = (...v) => {const b=Buffer.alloc(v.length*4); v.forEach((w,i)=>b.writeUInt32BE(w,i*4)); return b;};
const record = (tag,...parts) => {const body=Buffer.concat([Buffer.from(tag),...parts]); return Buffer.concat([words(body.length),body]);};

function syntheticUnits() {
  // AUD delimits access units even if the encoder emits multiple slices. Test content only.
  const data = execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=lime:s=320x180:r=10',
    '-frames:v','6','-pix_fmt','yuv420p','-c:v','libx264','-preset','ultrafast','-tune','zerolatency',
    '-x264-params','aud=1:keyint=3:min-keyint=3:scenecut=0:bframes=0:repeat-headers=1',
    '-f','h264','pipe:1'], {maxBuffer:MAX_QUEUED,timeout:5000});
  const delimiters=[];
  for(let i=0;i+3<data.length;i++) {
    if(data[i] || data[i+1]) continue;
    const prefix = data[i+2]===1 ? 3 : data[i+2]===0 && data[i+3]===1 ? 4 : 0;
    if(prefix) { if((data[i+prefix]&31)===9) delimiters.push(i); i+=prefix-1; }
  }
  if(delimiters[0]!==0 || delimiters.length!==6) throw Error('Synthetic H.264 fixture lacks six AUD-delimited pictures');
  return delimiters.map((start,i)=>data.subarray(start,delimiters[i+1]??data.length));
}

export async function startFixture({publicOrigin, localWifi = false, repeat = false} = {}) {
  // For the next gate, bind ONLY the Mac's own Wi-Fi address and accept ONLY its own source IP.
  // Never accept a destination address from a client or forward any traffic.
  if (localWifi && !publicOrigin) throw Error('A fixed test page origin is required');
  const boundAddress = localWifi
    ? networkInterfaces().en0?.find(i=>i.family==='IPv4' && !i.internal &&
      /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(i.address))?.address
    : LOOPBACK;
  if (!boundAddress) throw Error('No private IPv4 on the Mac Wi-Fi interface (en0)');
  const units=syntheticUnits();
  const wire=stripTypeScriptTypes(await readFile(new URL('../../web/wire.ts',import.meta.url),'utf8'),{mode:'strip'});
  const stats={sessions:0,starts:0,quits:0};
  const wss=new WebSocketServer({noServer:true,clientTracking:true,perMessageDeflate:false,maxPayload:28,
    handleProtocols:offered=>offered.has(PROTOCOL) && PROTOCOL});
  let authority='',pageAuthority='',origin='';
  const limits={maxHeaderSize:4096,headersTimeout:3000,requestTimeout:3000};
  const pageServer=createServer(limits,(req,res)=>{
    if(req.headers.host!==pageAuthority || req.method!=='GET') {res.writeHead(403).end();return;}
    const files={
      '/':['text/html','<!doctype html><meta charset=utf-8><title>Synthetic Screen Cast only</title><script type=importmap>{"imports":{"#tg/panel":"/panel.mjs"}}</script>'],
      '/wire.mjs':['text/javascript',wire],
      // Small host-only bound; fixture records are under 256 KiB. No device contract generated or loaded.
      '/panel.mjs':['text/javascript','export const panelLimits={screencastRecordBytes:262144};']
    };
    if(!Object.hasOwn(files,req.url)) {res.writeHead(404).end();return;}
    const [type,data]=files[req.url];
    res.setHeader('Cache-Control','no-store'); res.setHeader('X-Content-Type-Options','nosniff');
    res.writeHead(200,{'Content-Type':type}).end(data);
  });
  const server=createServer(limits,(_req,res)=>res.writeHead(404).end());
  const connections=new Set();
  for(const s of [pageServer,server]) {
    s.maxConnections=8;
    s.on('connection',c=>{connections.add(c); c.setTimeout(5000,()=>c.destroy()); c.on('close',()=>connections.delete(c));});
  }
  server.on('upgrade',(req,socket,head)=>{
    const reject=(status)=>socket.end('HTTP/1.1 '+status+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    if(req.socket.remoteAddress!==boundAddress || req.method!=='GET' || req.url!==PATH ||
      req.headers.host!==authority || req.headers.origin!==origin || req.headers['sec-websocket-protocol']!==PROTOCOL) {
      reject('403 Forbidden'); return;
    }
    if(wss.clients.size) {reject('503 Service Unavailable');return;}
    wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws));
  });
  wss.on('connection',ws=>{
    stats.sessions++;
    let started=false, seq=0, bytes=0, ticker;
    const deadline=setTimeout(()=>ws.terminate(),repeat ? 18000 : 8000);
    const send=(tag,...parts)=>{
      if(ws.readyState!==WebSocket.OPEN) return;
      const packet=record(tag,...parts);
      if(ws.bufferedAmount+packet.length>MAX_QUEUED) {ws.terminate();return;}
      ws.send(packet,{binary:true,compress:false});
    };
    const stop=()=>{clearInterval(ticker);clearTimeout(deadline);};
    ws.on('close',stop); ws.on('error',()=>{stop(); /* ws closes invalid/oversized frames itself */});
    ws.on('message',(data,binary)=>{
      if(!binary) {ws.close(1003,'binary only');return;}
      if(data.length<8 || data.readUInt32BE(0)!==data.length-4) {ws.close(1008,'invalid record');return;}
      const tag=data.toString('latin1',4,8);
      if(!started && tag==='HELO' && data.length===28 && data.readUInt32BE(8)===5 &&
        (data.readUInt32BE(16)===1 || data.readUInt32BE(16)===0) && data.readUInt32BE(20)===0 && data.readUInt32BE(24)===0) {
        started=true; stats.starts++;
        send('INFO',words(5,data.readUInt32BE(12),320,180,FPS,1));
        ticker=setInterval(()=>{
          const frame=units[seq % units.length]; send('FRAM',words(0,seq*100000,seq),frame); seq++; bytes+=frame.length;
          if(seq % units.length===0) {
            if(!repeat) clearInterval(ticker);
            send('STAT',words(0,seq*100000,seq*100,seq,seq,0,0,bytes,Math.min(...units.map(u=>u.length)),Math.max(...units.map(u=>u.length)),2,0,0));
          }
        },1000/FPS);
      } else if(started && tag==='PING' && data.length===16) {
        send('PONG',data.subarray(8),words(0,seq*100000));
      } else if(started && tag==='QUIT' && data.length===8) {
        clearInterval(ticker); stats.quits++; send('DONE',Buffer.from('fixture complete')); ws.close(1000);
      } else {ws.close(1008,'unsupported fixture command');}
    });
  });
  const listen = (s,host=LOOPBACK) => new Promise((ok,no)=>{s.once('error',no); s.listen(0,host,ok);});
  await listen(pageServer);
  try { await listen(server,boundAddress); } catch(e) {pageServer.close(); throw e;}
  authority=boundAddress+':'+server.address().port;
  pageAuthority=LOOPBACK+':'+pageServer.address().port; origin=publicOrigin??'http://'+pageAuthority;
  return {origin,address:authority,url:'ws://'+authority+PATH,stats,async stop(){
    for(const ws of wss.clients) ws.terminate();
    for(const s of connections) s.destroy();
    await Promise.all([new Promise(ok=>wss.close(ok)),new Promise(ok=>server.close(ok)),new Promise(ok=>pageServer.close(ok))]);
  }};
}
