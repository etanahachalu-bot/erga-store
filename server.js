'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

// .env (ካለ)
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
}

const TOKEN = process.env.BOT_TOKEN || '';
const WEBAPP_URL = process.env.WEBAPP_URL || '';
const ADMINS = (process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const DEV = process.env.DEV_MODE === '1' && !TOKEN; // ቦት ቶከን ካለ የሙከራ መግቢያ አይሰራም
const PORT = Number(process.env.PORT || 3000);
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const UP = path.join(DATA, 'uploads');
fs.mkdirSync(UP, { recursive: true });

const db = new DatabaseSync(path.join(DATA, 'store.db'));
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS shops(
  id INTEGER PRIMARY KEY, owner TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  phone TEXT NOT NULL, pay_info TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending');
CREATE TABLE IF NOT EXISTS products(
  id INTEGER PRIMARY KEY, shop_id INTEGER NOT NULL, name TEXT NOT NULL, descr TEXT,
  price INTEGER NOT NULL, stock INTEGER NOT NULL, photo TEXT, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS orders(
  id INTEGER PRIMARY KEY, buyer TEXT NOT NULL, shop_id INTEGER NOT NULL, items TEXT NOT NULL,
  total INTEGER NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL, address TEXT NOT NULL,
  receipt TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'review', created TEXT DEFAULT CURRENT_TIMESTAMP);
`);
// የድሮ ዳታቤዝ ላይ አዲሶቹን አምዶች መጨመር
const cols = db.prepare('PRAGMA table_info(shops)').all().map(c => c.name);
for (const c of ['tele_no', 'tele_name', 'bank', 'bank_no', 'bank_name'])
  if (!cols.includes(c)) db.exec(`ALTER TABLE shops ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
const one = (q, ...a) => db.prepare(q).get(...a);
const all = (q, ...a) => db.prepare(q).all(...a);
const run = (q, ...a) => db.prepare(q).run(...a);

class Fail extends Error { constructor(code, msg) { super(msg); this.code = code; } }

async function tg(method, body) {
  if (!TOKEN) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return await r.json();
  } catch (e) { console.error('telegram', method, e.message); return null; }
}
const notify = (chat, text) => tg('sendMessage', { chat_id: chat, text });

function auth(req) {
  if (DEV && req.headers['x-dev-user']) return { id: String(req.headers['x-dev-user']), first_name: 'Test' };
  const p = new URLSearchParams(req.headers['x-init-data'] || '');
  const hash = p.get('hash');
  if (!TOKEN || !hash) throw new Fail(401, 'open_in_telegram');
  p.delete('hash');
  const check = [...p].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const want = crypto.createHmac('sha256', secret).update(check).digest('hex');
  const ok = hash.length === want.length && crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(want));
  if (!ok || Date.now() / 1000 - Number(p.get('auth_date')) > 86400) throw new Fail(401, 'open_in_telegram');
  const u = JSON.parse(p.get('user'));
  return { ...u, id: String(u.id) };
}

const str = (v, max, required = true) => {
  const s = String(v ?? '').trim();
  if ((required && !s) || s.length > max) throw new Fail(400, 'invalid');
  return s;
};
const int = (v, min, max) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Fail(400, 'invalid');
  return n;
};
function saveImage(dataUrl) {
  const m = /^data:image\/[a-z+]+;base64,(.+)$/.exec(dataUrl || '');
  if (!m) throw new Fail(400, 'bad_image');
  const b = Buffer.from(m[1], 'base64');
  const ext = b[0] === 0xff && b[1] === 0xd8 ? 'jpg'
    : b.subarray(0, 4).toString('hex') === '89504e47' ? 'png'
    : b.subarray(8, 12).toString() === 'WEBP' ? 'webp' : null;
  if (!ext || b.length > 4e6) throw new Fail(400, 'bad_image');
  const name = `${crypto.randomUUID()}.${ext}`;
  fs.writeFileSync(path.join(UP, name), b);
  return name;
}
const myShop = u => one('SELECT * FROM shops WHERE owner=?', u.id);
const approvedShop = u => {
  const s = myShop(u);
  if (!s || s.status !== 'approved') throw new Fail(403, 'forbidden');
  return s;
};
const isAdmin = u => ADMINS.includes(u.id);

const routes = [
  ['GET', /^\/api\/me$/, u => ({ admin: isAdmin(u), shop: myShop(u) || null, name: u.first_name })],

  ['GET', /^\/api\/products$/, () => all(`SELECT p.id,p.name,p.descr,p.price,p.stock,p.photo,
      s.id shop_id,s.name shop,s.pay_info,s.phone shop_phone
    FROM products p JOIN shops s ON s.id=p.shop_id
    WHERE p.active=1 AND s.status='approved' ORDER BY p.id DESC`)],

  ['POST', /^\/api\/shop$/, (u, b) => {
    const name = str(b.name, 60), phone = str(b.phone, 20);
    if (!b.use_tele && !b.use_bank) throw new Fail(400, 'pick_payment');
    const tele = b.use_tele ? [str(b.tele_no, 20), str(b.tele_name, 60)] : ['', ''];
    const bank = b.use_bank ? [str(b.bank, 40), str(b.bank_no, 30), str(b.bank_name, 60)] : ['', '', ''];
    const pay = [
      b.use_tele && `ቴሌብር / Telebirr: ${tele[0]}\n${tele[1]}`,
      b.use_bank && `${bank[0]}: ${bank[1]}\n${bank[2]}`,
    ].filter(Boolean).join('\n\n');
    const s = myShop(u);
    if (s) run('UPDATE shops SET name=?,phone=?,pay_info=? WHERE id=?', name, phone, pay, s.id);
    else {
      run('INSERT INTO shops(owner,name,phone,pay_info) VALUES(?,?,?,?)', u.id, name, phone, pay);
      ADMINS.forEach(a => notify(a, `🆕 አዲስ ነጋዴ ማጽደቂያ ይጠብቃል / New shop: ${name} (${phone})`));
    }
    run('UPDATE shops SET tele_no=?,tele_name=?,bank=?,bank_no=?,bank_name=? WHERE owner=?', ...tele, ...bank, u.id);
    return myShop(u);
  }],

  // ነጋዴው ሙሉ በሙሉ ሲወጣ፦ የግል መረጃውና እቃዎቹ ይሰረዛሉ፤ የገዢዎች የቀድሞ ትዕዛዝ ታሪክ ይቀራል
  ['DELETE', /^\/api\/shop$/, u => {
    const s = myShop(u);
    if (!s) throw new Fail(404, 'not_found');
    if (one("SELECT 1 x FROM orders WHERE shop_id=? AND status IN ('review','confirmed')", s.id)) throw new Fail(409, 'open_orders');
    const photos = all('SELECT photo FROM products WHERE shop_id=? AND photo IS NOT NULL', s.id);
    run('UPDATE products SET active=0,photo=NULL WHERE shop_id=?', s.id);
    run("UPDATE shops SET owner=?,phone='',pay_info='',tele_no='',tele_name='',bank='',bank_no='',bank_name='',status='closed' WHERE id=?", `closed:${s.id}`, s.id);
    for (const p of photos) fs.rmSync(path.join(UP, p.photo), { force: true });
    ADMINS.forEach(a => notify(a, `🚪 ነጋዴ ወጥቷል / Shop closed: ${s.name}`));
    return { ok: true };
  }],

  ['GET', /^\/api\/my\/products$/, u => all('SELECT * FROM products WHERE shop_id=? AND active=1 ORDER BY id DESC', approvedShop(u).id)],

  ['POST', /^\/api\/my\/products$/, (u, b) => {
    const s = approvedShop(u);
    const name = str(b.name, 80), descr = str(b.descr, 500, false);
    const price = int(b.price, 1, 1e8), stock = int(b.stock, 0, 1e6);
    if (b.id) {
      const old = one('SELECT * FROM products WHERE id=? AND shop_id=?', int(b.id, 1, 1e12), s.id);
      if (!old) throw new Fail(404, 'not_found');
      const photo = b.photo ? saveImage(b.photo) : old.photo;
      run('UPDATE products SET name=?,descr=?,price=?,stock=?,photo=? WHERE id=?', name, descr, price, stock, photo, old.id);
    } else {
      run('INSERT INTO products(shop_id,name,descr,price,stock,photo) VALUES(?,?,?,?,?,?)',
        s.id, name, descr, price, stock, b.photo ? saveImage(b.photo) : null);
    }
    return { ok: true };
  }],

  ['DELETE', /^\/api\/my\/products\/(\d+)$/, (u, b, id) => {
    run('UPDATE products SET active=0 WHERE id=? AND shop_id=?', Number(id), approvedShop(u).id);
    return { ok: true };
  }],

  // አንድ ትዕዛዝ = አንድ ሱቅ፣ ምክንያቱም ክፍያው በቀጥታ ለነጋዴው ነው
  ['POST', /^\/api\/orders$/, (u, b) => {
    const shop = one("SELECT * FROM shops WHERE id=? AND status='approved'", int(b.shop_id, 1, 1e12));
    if (!shop) throw new Fail(404, 'not_found');
    const name = str(b.name, 60), phone = str(b.phone, 20), address = str(b.address, 200);
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 30) throw new Fail(400, 'invalid');
    let total = 0, id, receipt;
    db.exec('BEGIN IMMEDIATE');
    try {
      const items = b.items.map(i => {
        const qty = int(i.qty, 1, 1000);
        const p = one('SELECT * FROM products WHERE id=? AND shop_id=? AND active=1', int(i.id, 1, 1e12), shop.id);
        if (!p) throw new Fail(404, 'not_found');
        const changed = run('UPDATE products SET stock=stock-? WHERE id=? AND stock>=?', qty, p.id, qty).changes;
        if (!changed) throw new Fail(409, 'out_of_stock');
        total += p.price * qty;
        return { id: p.id, name: p.name, price: p.price, qty };
      });
      // ገዢው ያየው ዋጋ ከተቀየረ ትዕዛዙ አይመዘገብም
      if (total !== b.total) throw new Fail(409, 'price_changed');
      receipt = saveImage(b.receipt);
      id = Number(run('INSERT INTO orders(buyer,shop_id,items,total,name,phone,address,receipt) VALUES(?,?,?,?,?,?,?,?)',
        u.id, shop.id, JSON.stringify(items), total, name, phone, address, receipt).lastInsertRowid);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    notify(shop.owner, `🛒 አዲስ ትዕዛዝ #${id}: ${total} ብር። አፑን ከፍተው ክፍያውን ያረጋግጡ።`);
    return { id };
  }],

  ['GET', /^\/api\/orders$/, u => all(`SELECT o.id,o.items,o.total,o.status,o.created,s.name shop,s.phone shop_phone
    FROM orders o JOIN shops s ON s.id=o.shop_id WHERE buyer=? ORDER BY o.id DESC`, u.id)],

  ['GET', /^\/api\/my\/orders$/, u => all('SELECT * FROM orders WHERE shop_id=? ORDER BY id DESC', approvedShop(u).id)],

  ['POST', /^\/api\/my\/orders\/(\d+)$/, (u, b, id) => {
    const s = approvedShop(u);
    const o = one('SELECT * FROM orders WHERE id=? AND shop_id=?', Number(id), s.id);
    if (!o) throw new Fail(404, 'not_found');
    const next = { review: ['confirmed', 'rejected'], confirmed: ['delivered'] }[o.status] || [];
    if (!next.includes(b.status)) throw new Fail(409, 'invalid');
    run('UPDATE orders SET status=? WHERE id=?', b.status, o.id);
    if (b.status === 'rejected') // ዕቃውን ወደ ክምችት መመለስ
      for (const i of JSON.parse(o.items)) run('UPDATE products SET stock=stock+? WHERE id=?', i.qty, i.id);
    const msg = { confirmed: '✅ ክፍያዎ ተረጋግጧል', delivered: '📦 ትዕዛዝዎ ተልኳል/ደርሷል',
      rejected: `❌ ክፍያው አልተረጋገጠም። ነጋዴውን ያነጋግሩ፦ ${s.phone}` }[b.status];
    notify(o.buyer, `${msg} (#${o.id} · ${s.name})`);
    return { ok: true };
  }],

  ['GET', /^\/api\/admin\/shops$/, u => {
    if (!isAdmin(u)) throw new Fail(403, 'forbidden');
    return all("SELECT * FROM shops WHERE status<>'closed' ORDER BY id DESC");
  }],
  ['POST', /^\/api\/admin\/shops\/(\d+)$/, (u, b, id) => {
    if (!isAdmin(u)) throw new Fail(403, 'forbidden');
    if (!['approved', 'suspended'].includes(b.status)) throw new Fail(400, 'invalid');
    const s = one("SELECT * FROM shops WHERE id=? AND status<>'closed'", Number(id));
    if (!s) throw new Fail(404, 'not_found');
    run('UPDATE shops SET status=? WHERE id=?', b.status, s.id);
    notify(s.owner, b.status === 'approved' ? '✅ ሱቅዎ ጸድቋል። እቃ መጨመር ይችላሉ።' : '⛔ ሱቅዎ ታግዷል።');
    return { ok: true };
  }],
];

const send = (res, code, body, type = 'application/json', cache = 'no-store') => {
  res.writeHead(code, { 'content-type': type, 'cache-control': cache, 'x-content-type-options': 'nosniff' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};
const TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 6e6) throw new Fail(413, 'too_large');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString() || '{}') || {}; }
  catch { throw new Fail(400, 'invalid'); }
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname === '/') return send(res, 200, fs.readFileSync(path.join(__dirname, 'public/index.html')), 'text/html; charset=utf-8');

    // የእቃ ፎቶ ለሁሉም ይታያል
    let m = pathname.match(/^\/photo\/([\w-]+\.(jpg|png|webp))$/);
    if (m && one('SELECT 1 x FROM products WHERE photo=?', m[1]))
      return send(res, 200, fs.readFileSync(path.join(UP, m[1])), TYPES[m[2]], 'public, max-age=86400');

    // ደረሰኝ ለገዢው፣ ለነጋዴው እና ለአስተዳዳሪው ብቻ
    m = pathname.match(/^\/api\/receipt\/(\d+)$/);
    if (m) {
      const u = auth(req);
      const o = one('SELECT o.*,s.owner FROM orders o JOIN shops s ON s.id=o.shop_id WHERE o.id=?', Number(m[1]));
      if (!o || (o.buyer !== u.id && o.owner !== u.id && !isAdmin(u))) throw new Fail(404, 'not_found');
      return send(res, 200, fs.readFileSync(path.join(UP, o.receipt)), TYPES[o.receipt.split('.').pop()]);
    }

    for (const [method, re, fn] of routes) {
      const hit = req.method === method && pathname.match(re);
      if (!hit) continue;
      const u = auth(req);
      const body = method === 'POST' ? await readBody(req) : {};
      return send(res, 200, fn(u, body, hit[1]));
    }
    throw new Fail(404, 'not_found');
  } catch (e) {
    if (!(e instanceof Fail)) console.error(e);
    send(res, e.code && e instanceof Fail ? e.code : 500, { error: e instanceof Fail ? e.message : 'server' });
  }
});

async function poll() {
  let offset = 0;
  for (;;) {
    const r = await tg('getUpdates', { offset, timeout: 50 });
    if (!r?.ok) { await new Promise(s => setTimeout(s, 5000)); continue; }
    for (const up of r.result) {
      offset = up.update_id + 1;
      const msg = up.message;
      if (!msg?.text) continue;
      if (msg.text.startsWith('/id')) await notify(msg.chat.id, `ID: ${msg.from.id}`);
      else if (msg.text.startsWith('/start')) await tg('sendMessage', {
        chat_id: msg.chat.id, text: 'እንኳን ወደ ኤርጋ ስቶር በደህና መጡ! 🛍\nWelcome to Erga Store!',
        reply_markup: WEBAPP_URL ? { inline_keyboard: [[{ text: '🛍 ኤርጋ ስቶር ክፈት / Open', web_app: { url: WEBAPP_URL } }]] } : undefined });
    }
  }
}

server.listen(PORT, DEV ? '127.0.0.1' : '0.0.0.0', () => {
  console.log(`http://localhost:${PORT}${DEV ? '  (DEV MODE)' : ''}`);
  if (TOKEN) poll();
});
