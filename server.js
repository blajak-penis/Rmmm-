// Fennec VR relay: Roblox script (host) <-> WebXR browser (viewer), paired by a typed session text.
const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');

const app = express();
const server = http.createServer(app);
// works whether index.html sits in a public/ folder or loose next to server.js
const path = require('path'), fs = require('fs');
const pub = path.join(__dirname, 'public');
if (fs.existsSync(pub)) app.use(express.static(pub));
app.get('/', (_, res) => {
  const f = [path.join(pub, 'index.html'), path.join(__dirname, 'index.html')].find(fs.existsSync);
  f ? res.sendFile(f) : res.status(404).send('index.html not found - upload it next to server.js or in a public/ folder');
});
app.get('/health', (_, r) => r.send('ok'));

// /yourcode also works (easy to type in the address bar): same page, the client reads the code from the path
app.get(/^\/([A-Za-z0-9_-]{3,40})$/, (_, res) => {
  const f = [path.join(pub, 'index.html'), path.join(__dirname, 'index.html')].find(fs.existsSync);
  f ? res.sendFile(f) : res.sendStatus(404);
});

// ---------- rooms ----------
const SESS = /^[A-Za-z0-9_-]{3,40}$/;
const rooms = new Map();
const room = s => {
  if (!rooms.has(s)) rooms.set(s, { parts: new Map(), host: null, viewers: new Set(), players: [], me: null, seen: Date.now() });
  const r = rooms.get(s); r.seen = Date.now(); return r;
};
setInterval(() => {
  for (const [k, r] of rooms) if (!r.host && !r.viewers.size && Date.now() - r.seen > 10 * 60e3) rooms.delete(k);
}, 60e3);

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true, maxPayload: 32e6 });
server.on('upgrade', (req, sock, head) => {
  const u = new URL(req.url, 'http://x');
  const s = u.searchParams.get('s') || '';
  if (!['/host', '/view'].includes(u.pathname) || !SESS.test(s)) return sock.destroy();
  wss.handleUpgrade(req, sock, head, ws => onConn(ws, u.pathname, s));
});
const open = w => w.readyState === 1;

function onConn(ws, path, s) {
  const r = room(s);
  if (path === '/host') {
    if (r.host && open(r.host)) r.host.close();
    r.host = ws; r.parts.clear();
    for (const v of r.viewers) open(v) && v.send(JSON.stringify({ t: 'reset' }));
    ws.on('message', raw => {
      const txt = raw.toString(); let m; try { m = JSON.parse(txt); } catch { return; }
      if (m.t === 'w') {
        for (const id of m.d || []) r.parts.delete(id);
        for (const u of m.u || []) { const o = r.parts.get(u.i); r.parts.set(u.i, o ? Object.assign(o, u) : u); }
      } else if (m.t === 'pl') r.players = m.p || [];
      else if (m.t !== 'me') return;
      for (const v of r.viewers) open(v) && v.send(txt);
    });
    ws.on('close', () => {
      if (r.host === ws) { r.host = null; for (const v of r.viewers) open(v) && v.send(JSON.stringify({ t: 'host', on: false })); }
    });
  } else {
    r.viewers.add(ws);
    ws.send(JSON.stringify({ t: 'snap', parts: [...r.parts.values()], players: r.players, host: !!r.host }));
    ws.on('message', raw => {
      if (r.host && open(r.host)) { try { if (JSON.parse(raw.toString()).t === 'in') r.host.send(raw.toString()); } catch {} }
    });
    ws.on('close', () => r.viewers.delete(ws));
  }
}

// ---------- Roblox assets (proxied so the browser has no CORS/auth trouble) ----------
const cache = new Map();
const remember = (k, v) => { cache.set(k, v); if (cache.size > 400) cache.delete(cache.keys().next().value); return v; };
const UA = { 'User-Agent': 'Mozilla/5.0 fennec-vr' };
async function getBytes(url) {
  const r = await fetch(url, { headers: UA, redirect: 'follow' });
  if (!r.ok) throw new Error(url + ' ' + r.status);
  return Buffer.from(await r.arrayBuffer());
}
const asset = id => getBytes(`https://assetdelivery.roblox.com/v1/asset/?id=${id}`);
const imgType = b =>
  b[0] === 0x89 && b[1] === 0x50 ? 'image/png' :
  b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' :
  b.toString('latin1', 0, 4) === 'RIFF' ? 'image/webp' : null;

app.get('/tex/:id(\\d+)', async (req, res) => {
  const id = req.params.id, k = 'tex' + id;
  try {
    let hit = cache.get(k);
    if (!hit) {
      let buf = await asset(id);
      if (!imgType(buf)) { // Decal assets are tiny XML pointing at the real image id
        const m = buf.toString('utf8', 0, 3000).match(/(?:\?id=|rbxassetid:\/\/)(\d+)/);
        if (m) buf = await asset(m[1]);
      }
      if (!imgType(buf)) { // last resort: thumbnail
        const j = await (await fetch(`https://thumbnails.roblox.com/v1/assets?assetIds=${id}&size=420x420&format=Png`, { headers: UA })).json();
        const url = j.data && j.data[0] && j.data[0].imageUrl;
        if (!url) throw new Error('no image');
        buf = await getBytes(url);
      }
      hit = remember(k, { buf, type: imgType(buf) || 'image/png' });
    }
    res.set({ 'Content-Type': hit.type, 'Cache-Control': 'public, max-age=86400' }).send(hit.buf);
  } catch (e) { res.sendStatus(404); }
});

// Roblox .mesh (v1 text, v2, v3, v4) -> tiny binary: u32 nv, u32 ni, f32 pos[3nv], f32 nrm[3nv], f32 uv[2nv], u32 idx[ni]
function parseMesh(b) {
  const head = b.toString('latin1', 0, 12);
  if (!head.startsWith('version ')) throw new Error('not a mesh');
  const ver = parseFloat(head.slice(8, 12));
  let pos = [], nrm = [], uv = [], idx = [];
  if (ver < 2) {
    const nums = (b.toString('utf8').split('\n').slice(2).join(' ').match(/-?\d+\.?\d*(?:[eE][-+]?\d+)?/g) || []).map(Number);
    const sc = ver < 1.01 ? 0.5 : 1, nv = Math.floor(nums.length / 9);
    for (let i = 0; i < nv; i++) {
      const o = i * 9;
      pos.push(nums[o] * sc, nums[o + 1] * sc, nums[o + 2] * sc);
      nrm.push(nums[o + 3], nums[o + 4], nums[o + 5]);
      uv.push(nums[o + 6], 1 - nums[o + 7]); idx.push(i);
    }
  } else {
    let nv, nf, vsz, start, lod = null;
    const hs = b.readUInt16LE(13);
    if (ver < 3) { vsz = b[15]; nv = b.readUInt32LE(17); nf = b.readUInt32LE(21); start = 13 + hs; }
    else if (ver < 4) { vsz = b[15]; const nl = b.readUInt16LE(19); nv = b.readUInt32LE(21); nf = b.readUInt32LE(25); start = 13 + hs; lod = { n: nl }; }
    else if (ver < 5) { vsz = 40; nv = b.readUInt32LE(17); nf = b.readUInt32LE(21); const nl = b.readUInt16LE(25), bones = b.readUInt16LE(27); start = 13 + hs; lod = { n: nl, bones }; }
    else throw new Error('unsupported mesh version ' + ver);
    for (let i = 0; i < nv; i++) {
      const o = start + i * vsz;
      pos.push(b.readFloatLE(o), b.readFloatLE(o + 4), b.readFloatLE(o + 8));
      nrm.push(b.readFloatLE(o + 12), b.readFloatLE(o + 16), b.readFloatLE(o + 20));
      uv.push(b.readFloatLE(o + 24), 1 - b.readFloatLE(o + 28));
    }
    let fo = start + nv * vsz + (lod && lod.bones ? nv * 8 : 0);
    let faces = nf;
    if (lod && lod.n >= 2) { // keep only the highest quality LOD
      const lo = fo + nf * 12 + (ver >= 4 ? 0 : 0);
      const l1 = b.readUInt32LE(lo + 4);
      if (l1 > 0 && l1 <= nf) faces = l1;
    }
    for (let i = 0; i < faces * 3; i++) idx.push(b.readUInt32LE(fo + i * 4));
  }
  const nvv = pos.length / 3, out = Buffer.alloc(8 + nvv * 32 + idx.length * 4);
  out.writeUInt32LE(nvv, 0); out.writeUInt32LE(idx.length, 4);
  let o = 8;
  for (const a of [pos, nrm, uv]) for (const v of a) { out.writeFloatLE(v, o); o += 4; }
  for (const v of idx) { out.writeUInt32LE(v, o); o += 4; }
  return out;
}
app.get('/mesh/:id(\\d+)', async (req, res) => {
  const id = req.params.id, k = 'mesh' + id;
  try {
    const buf = cache.get(k) || remember(k, parseMesh(await asset(id)));
    res.set({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' }).send(buf);
  } catch (e) { res.sendStatus(404); }
});

server.listen(process.env.PORT || 3000, () => console.log('fennec-vr up'));
