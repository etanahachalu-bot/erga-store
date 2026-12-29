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
const VOLUME = process.env.RAILWAY_VOLUME_MOUNT_PATH || '';
const DATA = process.env.DATA_DIR || VOLUME || path.join(__dirname, 'data');
// Railway ላይ ዳታው Volume ውስጥ ካልሆነ በእያንዳንዱ ዝማኔ ይጠፋል
const AT_RISK = !!process.env.RAILWAY_ENVIRONMENT_ID &&
  (!VOLUME || path.relative(VOLUME, path.resolve(DATA)).startsWith('..'));
if (AT_RISK) console.warn('WARNING: data is NOT on a Railway Volume and will be lost on the next deploy');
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
if (!cols.includes('close_req')) db.exec('ALTER TABLE shops ADD COLUMN close_req INTEGER NOT NULL DEFAULT 0');
if (!db.prepare('PRAGMA table_info(products)').all().some(c => c.name === 'approved'))
  db.exec('ALTER TABLE products ADD COLUMN approved INTEGER NOT NULL DEFAULT 0');
for (const c of ['brand', 'cond'])
  if (!db.prepare('PRAGMA table_info(products)').all().some(x => x.name === c))
    db.exec(`ALTER TABLE products ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
for (const t of ['shops', 'products'])
  if (!db.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === 'code'))
    db.exec(`ALTER TABLE ${t} ADD COLUMN code TEXT NOT NULL DEFAULT ''`);
// ነጋዴው በወረቀት ጽፎ ከእቃው ጋር የሚያነሳው ኮድ፤ ፎቶ በገባ ቁጥር ይቀየራል
const newCode = () => `ERGA-${crypto.randomInt(1000, 10000)}`;
db.exec(`CREATE TABLE IF NOT EXISTS users(
  tg TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
  fin TEXT NOT NULL DEFAULT '', fin_hash TEXT NOT NULL DEFAULT '', card TEXT NOT NULL DEFAULT '', selfie TEXT NOT NULL DEFAULT '',
  code TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'none', consent_at TEXT NOT NULL DEFAULT '')`);
if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'num_ok'))
  db.exec('ALTER TABLE users ADD COLUMN num_ok INTEGER NOT NULL DEFAULT 0');
if (!db.prepare('PRAGMA table_info(products)').all().some(c => c.name === 'photos'))
  db.exec("ALTER TABLE products ADD COLUMN photos TEXT NOT NULL DEFAULT '[]'");
db.exec(`UPDATE products SET photos=json_array(photo) WHERE photo IS NOT NULL AND photos='[]'`);
// የተረጋገጠ ሻጭ ሱቅ ሁለተኛ ማጽደቅ አያስፈልገውም
db.exec("UPDATE shops SET status='approved' WHERE status='pending' AND owner IN (SELECT tg FROM users WHERE status='approved' AND role='seller')");
if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'back'))
  db.exec("ALTER TABLE users ADD COLUMN back TEXT NOT NULL DEFAULT ''");
db.exec("UPDATE users SET status='approved' WHERE role='buyer' AND status='pending'"); // ገዢ ማጽደቅ አያስፈልገውም
db.exec(`
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL, buyer TEXT NOT NULL,
  sender TEXT NOT NULL, text TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(product_id, buyer);
CREATE TABLE IF NOT EXISTS reviews(id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, product_id INTEGER NOT NULL,
  name TEXT NOT NULL, stars INTEGER NOT NULL, text TEXT NOT NULL DEFAULT '', media TEXT NOT NULL DEFAULT '[]',
  created TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(order_id, product_id));
CREATE TABLE IF NOT EXISTS media(name TEXT PRIMARY KEY, owner TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
`);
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
const SECRET = process.env.DATA_KEY || (DEV ? 'dev-only-key' : '');
const KEY = SECRET.length >= 8 ? crypto.createHash('sha256').update(SECRET).digest() : null;
const PRIV = path.join(DATA, 'private');
fs.mkdirSync(PRIV, { recursive: true });
const needKey = () => { if (!KEY) throw new Fail(503, 'not_configured'); };
function seal(buf) {
  needKey();
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]);
}
function unseal(b) {
  needKey();
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}
function sealImage(dataUrl) {
  const m = /^data:image\/jpeg;base64,(.+)$/.exec(dataUrl || '');
  const b = m && Buffer.from(m[1], 'base64');
  if (!b || b[0] !== 0xff || b[1] !== 0xd8 || b.length > 2.5e6) throw new Fail(400, 'bad_image');
  const name = crypto.randomUUID();
  fs.writeFileSync(path.join(PRIV, name), seal(b));
  return name;
}
const dropImages = x => [x.card, x.back, x.selfie].filter(Boolean).forEach(n => fs.rmSync(path.join(PRIV, n), { force: true }));
function userRow(u) {
  let x = one('SELECT * FROM users WHERE tg=?', u.id);
  if (!x) { run('INSERT INTO users(tg,code) VALUES(?,?)', u.id, newCode()); x = one('SELECT * FROM users WHERE tg=?', u.id); }
  return x;
}
const verified = (u, role) => isAdmin(u) || !!one("SELECT 1 x FROM users WHERE tg=? AND role=? AND status='approved'", u.id, role);
const needVerified = (u, role) => { if (!verified(u, role)) throw new Fail(403, 'verify_first'); };
// የሱቁ ባለቤት የተረጋገጠ ሻጭ (ወይም አስተዳዳሪ) መሆን አለበት
const OK_OWNER = `(s.owner IN (SELECT tg FROM users WHERE status='approved' AND role='seller')
  OR s.owner IN (${ADMINS.map(a => `'${a.replace(/\D/g, '')}'`).join(',') || "''"}))`;
function saveImages(list) {
  if (!Array.isArray(list) || !list.length || list.length > 5) throw new Fail(400, 'need_photo');
  return list.map(saveImage);
}
const myShop = u => one('SELECT * FROM shops WHERE owner=?', u.id);
const approvedShop = u => {
  needVerified(u, 'seller');
  const s = myShop(u);
  if (!s || s.status !== 'approved') throw new Fail(403, 'forbidden');
  return s;
};
const isAdmin = u => ADMINS.includes(u.id);

// የግል መረጃውና እቃዎቹ ይሰረዛሉ፤ የገዢዎች የቀድሞ ትዕዛዝ ታሪክ ይቀራል
function closeShop(s) {
  if (one("SELECT 1 x FROM orders WHERE shop_id=? AND status IN ('review','confirmed')", s.id)) throw new Fail(409, 'open_orders');
  const photos = all('SELECT photos FROM products WHERE shop_id=?', s.id).flatMap(p => JSON.parse(p.photos));
  run("UPDATE products SET active=0,photo=NULL,photos='[]' WHERE shop_id=?", s.id);
  run("UPDATE shops SET owner=?,phone='',pay_info='',tele_no='',tele_name='',bank='',bank_no='',bank_name='',status='closed',close_req=0 WHERE id=?", `closed:${s.id}`, s.id);
  for (const n of photos) fs.rmSync(path.join(UP, n), { force: true });
}

function withCode(s) {
  if (!s) return null;
  if (!s.code) run('UPDATE shops SET code=? WHERE id=?', s.code = newCode(), s.id);
  return s;
}

function thread(u, productId, buyerId) {
  const p = one(`SELECT p.*,s.owner,s.name shop,s.status shop_status FROM products p JOIN shops s ON s.id=p.shop_id WHERE p.id=?`, int(productId, 1, 1e12));
  if (!p) throw new Fail(404, 'not_found');
  const side = p.owner === u.id ? 's' : 'b';
  const buyer = side === 's' ? String(buyerId ?? '') : u.id;
  const exists = one('SELECT 1 x FROM messages WHERE product_id=? AND buyer=?', p.id, buyer);
  if (!exists && (side === 's' || !p.active || !p.approved || p.shop_status !== 'approved')) throw new Fail(404, 'not_found');
  return { p, side, buyer };
}

// የደረጃ ፎቶ/ቪዲዮ (እንደ ጥሬ ፋይል ይላካል)
async function uploadMedia(req, u) {
  const can = isAdmin(u) || one(`SELECT 1 x FROM orders WHERE buyer=? AND status IN ('confirmed','delivered')`, u.id);
  if (!can || one('SELECT COUNT(*) n FROM media WHERE owner=?', u.id).n >= 8) throw new Fail(403, 'forbidden');
  const b = await readRaw(req, 25e6);
  const brand = b.subarray(8, 12).toString();
  const ext = b[0] === 0xff && b[1] === 0xd8 ? 'jpg'
    : b.subarray(4, 8).toString() === 'ftyp' && !/heic|heix|mif1|avif/.test(brand) ? 'mp4'
    : b.subarray(0, 4).toString('hex') === '1a45dfa3' ? 'webm' : null;
  if (!ext) throw new Fail(400, 'bad_media');
  const name = `${crypto.randomUUID()}.${ext}`;
  fs.writeFileSync(path.join(UP, name), b);
  run('INSERT INTO media(name,owner) VALUES(?,?)', name, u.id);
  return { name };
}
// ያልተጠቀሙባቸውን ፋይሎች ማጽዳት
function sweepMedia() {
  for (const m of all("SELECT name FROM media WHERE created<datetime('now','-1 day')")) {
    fs.rmSync(path.join(UP, m.name), { force: true });
    run('DELETE FROM media WHERE name=?', m.name);
  }
}
sweepMedia();
setInterval(sweepMedia, 36e5).unref();

// ቪዲዮ በስልክ ላይ እንዲጫወት Range ያስፈልጋል
function sendFile(req, res, file, type) {
  const size = fs.statSync(file).size;
  const head = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0, end = size - 1;
  if (m && (m[1] || m[2])) {
    start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    if (m[1] && m[2]) end = Math.min(end, Number(m[2]));
    if (start > end) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end(); }
    head['content-range'] = `bytes ${start}-${end}/${size}`;
  }
  res.writeHead(head['content-range'] ? 206 : 200, { ...head, 'content-length': end - start + 1 });
  fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
}

const routes = [
  ['GET', /^\/api\/me$/, u => ({ admin: isAdmin(u), at_risk: isAdmin(u) && AT_RISK, shop: withCode(myShop(u)), name: u.first_name,
    user: (({ role, status, code, name, phone }) => ({ role, status, code, name, phone }))(userRow(u)) })],

  // ገዢ፦ ስምና ስልክ ብቻ፣ ወዲያው ይፈቀዳል። ሻጭ፦ የፋይዳ ቁጥርና መታወቂያ፣ አስተዳዳሪ ያጸድቃል
  ['POST', /^\/api\/register$/, (u, b) => {
    const x = userRow(u);
    if (!['none', 'rejected'].includes(x.status)) throw new Fail(409, 'invalid');
    if (!['buyer', 'seller'].includes(b.role)) throw new Fail(400, 'invalid');
    const name = str(b.name, 60), phone = str(b.phone, 20);
    if (b.role === 'buyer') {
      run("UPDATE users SET role='buyer',name=?,phone=?,status='approved' WHERE tg=?", name, phone, u.id);
      return { ok: true };
    }
    needKey();
    if (!b.consent) throw new Fail(400, 'invalid');
    const fin = String(b.fin ?? '').replace(/[\s-]/g, '');
    if (!/^(\d{12}|\d{16})$/.test(fin)) throw new Fail(400, 'bad_fin');
    const hash = crypto.createHmac('sha256', KEY).update(fin).digest('hex');
    if (one("SELECT 1 x FROM users WHERE fin_hash=? AND tg<>?", hash, u.id)) throw new Fail(409, 'fin_used');
    if (!b.card || !b.back) throw new Fail(400, 'need_photo');
    const card = sealImage(b.card), back = sealImage(b.back);
    run("UPDATE users SET role='seller',name=?,phone=?,fin=?,fin_hash=?,card=?,back=?,selfie='',status='pending',consent_at=CURRENT_TIMESTAMP,num_ok=? WHERE tg=?",
      name, phone, seal(Buffer.from(fin)).toString('base64'), hash, card, back, b.num_ok === true ? 1 : 0, u.id);
    ADMINS.forEach(a => notify(a, `🪪 አዲስ ሻጭ ማጽደቂያ ይጠብቃል: ${name}`));
    return { ok: true };
  }],

  ['GET', /^\/api\/admin\/users$/, u => {
    if (!isAdmin(u)) throw new Fail(403, 'forbidden');
    return all("SELECT * FROM users WHERE status<>'none' ORDER BY status<>'pending', name")
      .map(x => ({ tg: x.tg, role: x.role, name: x.name, phone: x.phone, code: x.code, status: x.status, num_ok: x.num_ok,
        fin: x.fin ? unseal(Buffer.from(x.fin, 'base64')).toString() : '' }));
  }],
  ['POST', /^\/api\/admin\/users\/(\d+)$/, (u, b, id) => {
    if (!isAdmin(u)) throw new Fail(403, 'forbidden');
    const x = one('SELECT * FROM users WHERE tg=?', id);
    if (!x) throw new Fail(404, 'not_found');
    if (b.status === 'approved' && x.status !== 'rejected') { run("UPDATE users SET status='approved' WHERE tg=?", id);
      if (x.role === 'seller') run("UPDATE shops SET status='approved' WHERE owner=? AND status='pending'", id); }
    else if (b.status === 'blocked') run("UPDATE users SET status='blocked' WHERE tg=?", id); // ማስረጃው ይቀመጣል
    else if (b.status === 'rejected' && x.status === 'pending') {
      dropImages(x);
      run("UPDATE users SET status='rejected',fin='',fin_hash='',card='',back='',selfie='' WHERE tg=?", id);
    } else if (b.status === 'deleted') { dropImages(x); run('DELETE FROM users WHERE tg=?', id); return { ok: true }; }
    else throw new Fail(400, 'invalid');
    notify(id, { approved: '✅ ምዝገባዎ ጸድቋል።', blocked: '⛔ መለያዎ ታግዷል።', rejected: '❌ ምዝገባዎ አልጸደቀም። እንደገና ይመዝገቡ።' }[b.status]);
    return { ok: true };
  }],

  ['GET', /^\/api\/products$/, () => all(`SELECT p.id,p.name,p.brand,p.cond,p.photos,p.descr,p.price,p.stock,p.photo,
      s.id shop_id,s.name shop,s.pay_info,s.phone shop_phone,
      (SELECT ROUND(AVG(stars),1) FROM reviews r WHERE r.product_id=p.id AND r.stars>0) rating,
      (SELECT COUNT(*) FROM reviews r WHERE r.product_id=p.id AND r.stars>0) reviews
    FROM products p JOIN shops s ON s.id=p.shop_id
    WHERE p.active=1 AND p.approved=1 AND s.status='approved' AND ${OK_OWNER} ORDER BY p.id DESC`)],

  ['POST', /^\/api\/shop$/, (u, b) => {
    needVerified(u, 'seller');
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
      run("INSERT INTO shops(owner,name,phone,pay_info,status) VALUES(?,?,?,?,'approved')", u.id, name, phone, pay);
      ADMINS.forEach(a => notify(a, `🆕 አዲስ ሱቅ ተከፍቷል / New shop: ${name} (${phone})`));
    }
    run('UPDATE shops SET tele_no=?,tele_name=?,bank=?,bank_no=?,bank_name=? WHERE owner=?', ...tele, ...bank, u.id);
    return myShop(u);
  }],

  // ያልጸደቀ ሱቅ ወዲያው ይወጣል፤ የጸደቀ (ወይም የታገደ) ሱቅ አስተዳዳሪ ሲፈቅድ ብቻ
  ['DELETE', /^\/api\/shop$/, u => {
    const s = myShop(u);
    if (!s) throw new Fail(404, 'not_found');
    if (s.status === 'pending') { closeShop(s); return { closed: true }; }
    if (!s.close_req) {
      run('UPDATE shops SET close_req=1 WHERE id=?', s.id);
      ADMINS.forEach(a => notify(a, `🚪 ሱቅ መዝጋት ጥያቄ / Close request: ${s.name} (${s.phone})`));
    }
    return { closed: false };
  }],

  ['GET', /^\/api\/my\/products$/, u => all('SELECT * FROM products WHERE shop_id=? AND active=1 ORDER BY id DESC', approvedShop(u).id)],

  ['POST', /^\/api\/my\/products$/, (u, b) => {
    const s = approvedShop(u);
    const name = str(b.name, 80), descr = str(b.descr, 500, false);
    const price = int(b.price, 1, 1e8), stock = int(b.stock, 0, 1e6);
    const brand = str(b.brand, 40, false), cond = str(b.cond, 4);
    if (!['new', 'used'].includes(cond)) throw new Fail(400, 'invalid');
    if (b.id) {
      const old = one('SELECT * FROM products WHERE id=? AND shop_id=?', int(b.id, 1, 1e12), s.id);
      if (!old) throw new Fail(404, 'not_found');
      const names = b.photos ? saveImages(b.photos) : JSON.parse(old.photos);
      const photo = names[0] ?? null;
      const keep = !b.photos && name === old.name && descr === old.descr && brand === old.brand && cond === old.cond ? old.approved : 0;
      run('UPDATE products SET name=?,descr=?,price=?,stock=?,photo=?,photos=?,approved=?,brand=?,cond=? WHERE id=?', name, descr, price, stock, photo, JSON.stringify(names), keep, brand, cond, old.id);
      if (b.photos) for (const n of JSON.parse(old.photos)) fs.rmSync(path.join(UP, n), { force: true });
      if (!keep && old.approved) ADMINS.forEach(a => notify(a, `📷 እቃ ማጽደቂያ ይጠብቃል: ${name} (${s.name})`));
    } else {
      const names = saveImages(b.photos);
      run('INSERT INTO products(shop_id,name,descr,price,stock,photo,photos,brand,cond) VALUES(?,?,?,?,?,?,?,?,?)',
        s.id, name, descr, price, stock, names[0], JSON.stringify(names), brand, cond);
      ADMINS.forEach(a => notify(a, `📷 እቃ ማጽደቂያ ይጠብቃል: ${name} (${s.name})`));
    }
    if (b.photos) { // ይህ ፎቶ የተነሳበትን ኮድ መመዝገብና አዲስ ኮድ መስጠት
      const id = b.id ? Number(b.id) : one('SELECT MAX(id) id FROM products WHERE shop_id=?', s.id).id;
      run('UPDATE products SET code=? WHERE id=?', withCode(s).code, id);
      run('UPDATE shops SET code=? WHERE id=?', newCode(), s.id);
    }
    return { ok: true };
  }],

  ['DELETE', /^\/api\/my\/products\/(\d+)$/, (u, b, id) => {
    run('UPDATE products SET active=0 WHERE id=? AND shop_id=?', Number(id), approvedShop(u).id);
    return { ok: true };
  }],

  // አንድ ትዕዛዝ = አንድ ሱቅ፣ ምክንያቱም ክፍያው በቀጥታ ለነጋዴው ነው
  ['POST', /^\/api\/orders$/, (u, b) => {
    needVerified(u, 'buyer');
    const shop = one(`SELECT * FROM shops s WHERE id=? AND status='approved' AND ${OK_OWNER}`, int(b.shop_id, 1, 1e12));
    if (!shop) throw new Fail(404, 'not_found');
    const me = isAdmin(u) ? b : userRow(u);
    const name = str(me.name, 60), phone = str(me.phone, 20), address = str(b.address, 200);
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 30) throw new Fail(400, 'invalid');
    let total = 0, id, receipt;
    db.exec('BEGIN IMMEDIATE');
    try {
      const items = b.items.map(i => {
        const qty = int(i.qty, 1, 1000);
        const p = one('SELECT * FROM products WHERE id=? AND shop_id=? AND active=1 AND approved=1', int(i.id, 1, 1e12), shop.id);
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
    FROM orders o JOIN shops s ON s.id=o.shop_id WHERE buyer=? ORDER BY o.id DESC`, u.id)
    .map(o => ({ ...o, reviewed: all('SELECT product_id FROM reviews WHERE order_id=?', o.id).map(r => r.product_id) }))],

  // ደረጃ መስጠት፦ ክፍያው የተረጋገጠለት ገዢ ብቻ፣ ለአንድ ትዕዛዝ አንድ እቃ አንድ ጊዜ
  ['POST', /^\/api\/reviews$/, (u, b) => {
    const o = one("SELECT o.*,s.owner FROM orders o JOIN shops s ON s.id=o.shop_id WHERE o.id=? AND o.buyer=? AND o.status IN ('confirmed','delivered')",
      int(b.order_id, 1, 1e12), u.id);
    const pid = int(b.product_id, 1, 1e12);
    const item = o && JSON.parse(o.items).find(i => i.id === pid);
    if (!item) throw new Fail(404, 'not_found');
    if (one('SELECT 1 x FROM reviews WHERE order_id=? AND product_id=?', o.id, pid)) throw new Fail(409, 'reviewed');
    const stars = int(b.stars, 1, 5), text = str(b.text, 500, false);
    const media = Array.isArray(b.media) ? [...new Set(b.media.map(String))] : [];
    if (media.length > 4 || media.filter(n => /\.(mp4|webm)$/.test(n)).length > 1
      || media.some(n => !one('SELECT 1 x FROM media WHERE name=? AND owner=?', n, u.id))) throw new Fail(400, 'invalid');
    run('INSERT INTO reviews(order_id,product_id,name,stars,text,media) VALUES(?,?,?,?,?,?)',
      o.id, pid, o.name.split(' ')[0], stars, text, JSON.stringify(media));
    for (const n of media) run('DELETE FROM media WHERE name=?', n);
    notify(o.owner, `⭐ አዲስ ደረጃ (${stars}/5): ${item.name}`);
    return { ok: true };
  }],
  ['GET', /^\/api\/reviews$/, (u, b, id, q) =>
    all('SELECT id,name,stars,text,media,created FROM reviews WHERE product_id=? AND stars>0 ORDER BY id DESC LIMIT 50', int(q.get('product'), 1, 1e12))],
  ['DELETE', /^\/api\/admin\/reviews\/(\d+)$/, (u, b, id) => {
    if (!isAdmin(u)) throw new Fail(403, 'forbidden');
    const r = one('SELECT media FROM reviews WHERE id=?', Number(id));
    if (!r) throw new Fail(404, 'not_found');
    for (const n of JSON.parse(r.media)) fs.rmSync(path.join(UP, n), { force: true });
    // ትዕዛዙ ዳግም ደረጃ እንዳይሰጥበት መዝገቡ ይቀራል፤ ይዘቱ ብቻ ይጠፋል
    run("UPDATE reviews SET text='',media='[]',stars=0 WHERE id=?", Number(id));
    return { ok: true };
  }],

  // ቻት፦ አንድ ውይይት = አንድ እቃ + አንድ ገዢ
  ['GET', /^\/api\/chats$/, u => all(`SELECT m.product_id,m.buyer,p.name product,s.name shop,s.owner,
      COALESCE(NULLIF(x.name,''),'ገዢ') buyer_name,m.text last,
      (SELECT COUNT(*) FROM messages n WHERE n.product_id=m.product_id AND n.buyer=m.buyer AND n.seen=0
        AND n.sender=CASE WHEN s.owner=? THEN 'b' ELSE 's' END) unread
    FROM messages m JOIN products p ON p.id=m.product_id JOIN shops s ON s.id=p.shop_id LEFT JOIN users x ON x.tg=m.buyer
    WHERE (m.buyer=? OR s.owner=?) AND m.id=(SELECT MAX(id) FROM messages n WHERE n.product_id=m.product_id AND n.buyer=m.buyer)
    ORDER BY m.id DESC`, u.id, u.id, u.id)],
  ['GET', /^\/api\/chat$/, (u, b, id, q) => {
    const t = thread(u, q.get('product'), q.get('buyer'));
    run('UPDATE messages SET seen=1 WHERE product_id=? AND buyer=? AND sender=?', t.p.id, t.buyer, t.side === 's' ? 'b' : 's');
    return { side: t.side, product: t.p.name, price: t.p.price, shop: t.p.shop,
      messages: all('SELECT id,sender,text,created FROM messages WHERE product_id=? AND buyer=? ORDER BY id DESC LIMIT 200', t.p.id, t.buyer).reverse() };
  }],
  ['POST', /^\/api\/chat$/, (u, b) => {
    const t = thread(u, b.product_id, b.buyer), text = str(b.text, 500);
    if (t.side === 'b') needVerified(u, 'buyer'); else approvedShop(u);
    const recent = one(`SELECT COUNT(*) n FROM messages WHERE buyer=? AND sender=? AND created>datetime('now','-1 minute')`, t.buyer, t.side).n;
    if (recent >= 20) throw new Fail(429, 'slow_down');
    const unread = one('SELECT COUNT(*) n FROM messages WHERE product_id=? AND buyer=? AND sender=? AND seen=0', t.p.id, t.buyer, t.side).n;
    run('INSERT INTO messages(product_id,buyer,sender,text) VALUES(?,?,?,?)', t.p.id, t.buyer, t.side, text);
    if (!unread) notify(t.side === 'b' ? t.p.owner : t.buyer, `💬 አዲስ መልእክት: ${t.p.name}\nአፑን ከፍተው ይመልሱ።`);
    return { ok: true };
  }],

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

  ['GET', /^\/api\/admin\/products$/, u => {
    if (!isAdmin(u)) throw new Fail(403, 'forbidden');
    return all(`SELECT p.*,s.name shop FROM products p JOIN shops s ON s.id=p.shop_id
      WHERE p.active=1 AND p.approved=0 AND s.status<>'closed' ORDER BY p.id`);
  }],
  ['POST', /^\/api\/admin\/products\/(\d+)$/, (u, b, id) => {
    if (!isAdmin(u)) throw new Fail(403, 'forbidden');
    const p = one('SELECT p.*,s.owner FROM products p JOIN shops s ON s.id=p.shop_id WHERE p.id=? AND p.active=1', Number(id));
    if (!p) throw new Fail(404, 'not_found');
    // አስተዳዳሪው ያየው ፎቶና ጽሑፍ ከተቀየረ አይጸድቅም
    if (b.photos !== p.photos || b.name !== p.name || b.descr !== p.descr || b.brand !== p.brand || b.cond !== p.cond) throw new Fail(409, 'changed');
    if (b.ok) run('UPDATE products SET approved=1 WHERE id=?', p.id);
    else run('UPDATE products SET active=0 WHERE id=?', p.id);
    notify(p.owner, b.ok ? `✅ እቃዎ ጸድቋል: ${p.name}` : `❌ እቃዎ አልጸደቀም: ${p.name}። የእቃውን ትክክለኛ ፎቶ አንስተው እንደገና ይጨምሩ።`);
    return { ok: true };
  }],

  ['GET', /^\/api\/admin\/shops$/, u => {
    if (!isAdmin(u)) throw new Fail(403, 'forbidden');
    return all("SELECT * FROM shops WHERE status<>'closed' ORDER BY id DESC");
  }],
  ['POST', /^\/api\/admin\/shops\/(\d+)$/, (u, b, id) => {
    if (!isAdmin(u)) throw new Fail(403, 'forbidden');
    if (!['approved', 'suspended', 'closed', 'keep'].includes(b.status)) throw new Fail(400, 'invalid');
    const s = one("SELECT * FROM shops WHERE id=? AND status<>'closed'", Number(id));
    if (!s) throw new Fail(404, 'not_found');
    if (b.status === 'closed' || b.status === 'keep') {
      if (!s.close_req) throw new Fail(409, 'invalid');
      if (b.status === 'closed') closeShop(s);
      else run('UPDATE shops SET close_req=0 WHERE id=?', s.id);
      notify(s.owner, b.status === 'closed' ? '🚪 ሱቅዎ ተዘግቷል።' : '❗ ሱቅ የመዝጋት ጥያቄዎ አልተፈቀደም።');
      return { ok: true };
    }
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

async function readRaw(req, max) {
  const chunks = []; let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new Fail(413, 'too_large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
async function readBody(req) {
  const raw = await readRaw(req, 6e6);
  try { return JSON.parse(raw.toString() || '{}') || {}; }
  catch { throw new Fail(400, 'invalid'); }
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    if (pathname === '/') return send(res, 200, fs.readFileSync(path.join(__dirname, 'public/index.html')), 'text/html; charset=utf-8');

    // የእቃ ፎቶ ለሁሉም ይታያል
    let m = pathname.match(/^\/photo\/([\w-]+\.(jpg|png|webp))$/);
    if (m && one('SELECT 1 x FROM products, json_each(products.photos) j WHERE j.value=?', m[1]))
      return send(res, 200, fs.readFileSync(path.join(UP, m[1])), TYPES[m[2]], 'public, max-age=86400');

    m = pathname.match(/^\/media\/([\w-]+\.(jpg|mp4|webm))$/);
    if (m && one('SELECT 1 x FROM reviews, json_each(reviews.media) j WHERE j.value=?', m[1]))
      return sendFile(req, res, path.join(UP, m[1]), { jpg: 'image/jpeg', mp4: 'video/mp4', webm: 'video/webm' }[m[2]]);
    if (req.method === 'POST' && pathname === '/api/media') return send(res, 200, await uploadMedia(req, auth(req)));

    // ደረሰኝ ለገዢው፣ ለነጋዴው እና ለአስተዳዳሪው ብቻ
    m = pathname.match(/^\/api\/receipt\/(\d+)$/);
    if (m) {
      const u = auth(req);
      const o = one('SELECT o.*,s.owner FROM orders o JOIN shops s ON s.id=o.shop_id WHERE o.id=?', Number(m[1]));
      if (!o || (o.buyer !== u.id && o.owner !== u.id && !isAdmin(u))) throw new Fail(404, 'not_found');
      return send(res, 200, fs.readFileSync(path.join(UP, o.receipt)), TYPES[o.receipt.split('.').pop()]);
    }

    m = pathname.match(/^\/api\/admin\/users\/(\d+)\/(card|back|selfie)$/);
    if (m) {
      if (!isAdmin(auth(req))) throw new Fail(403, 'forbidden');
      const x = one('SELECT * FROM users WHERE tg=?', m[1]);
      if (!x?.[m[2]]) throw new Fail(404, 'not_found');
      return send(res, 200, unseal(fs.readFileSync(path.join(PRIV, x[m[2]]))), 'image/jpeg');
    }

    for (const [method, re, fn] of routes) {
      const hit = req.method === method && pathname.match(re);
      if (!hit) continue;
      const u = auth(req);
      const body = method === 'POST' ? await readBody(req) : {};
      return send(res, 200, fn(u, body, hit[1], searchParams));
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
