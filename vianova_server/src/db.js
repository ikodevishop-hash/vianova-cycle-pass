'use strict';
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const config = require('./config');
const { SEED_BIKES, SEED_NEWS, SEED_TERMS, SEED_STORES } = require('./seed');

fs.mkdirSync(config.dataDir, { recursive: true });
const db = new Database(path.join(config.dataDir, 'vianova.db'));
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    member_id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    email_verified INTEGER NOT NULL DEFAULT 0,
    verify_token TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bikes (
    id TEXT PRIMARY KEY,
    name TEXT, emoji TEXT, spec_short TEXT, spec_long TEXT,
    price_monthly INTEGER, frame_no TEXT, insurance TEXT,
    color TEXT, security_no TEXT, rented INTEGER DEFAULT 0,
    product_type TEXT DEFAULT 'rental',
    stock INTEGER, note TEXT, photos TEXT
  );
  CREATE TABLE IF NOT EXISTS rentals (
    rental_id TEXT PRIMARY KEY,
    member_id TEXT, bike_id TEXT, bike_name TEXT, spec_short TEXT,
    price_monthly INTEGER, customer_name TEXT, birthdate TEXT,
    address TEXT, phone TEXT, id_photo TEXT, started_at TEXT
  );
  CREATE TABLE IF NOT EXISTS news (
    id TEXT PRIMARY KEY, date TEXT, title TEXT, body TEXT, target TEXT
  );
  CREATE TABLE IF NOT EXISTS terms (
    lang TEXT PRIMARY KEY, text TEXT
  );
  CREATE TABLE IF NOT EXISTS stores (
    id TEXT PRIMARY KEY, name TEXT, address TEXT, phone TEXT, hours TEXT, holiday TEXT
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY, value TEXT
  );
`);

// ----- lightweight migrations (add columns to existing DBs) -----
function ensureColumn(table, col, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
}
// Rentals snapshot the reception store + bike details so certificates stay stable.
// returned_at: empty/NULL = active (レンタル中), set = returned (返却済み).
for (const col of ['store_id', 'store_name', 'store_address', 'store_phone', 'store_hours', 'store_holiday', 'bike_color', 'bike_security_no', 'returned_at', 'postal_code']) {
  ensureColumn('rentals', col, 'TEXT');
}
// Bikes: color / anti-theft registration no. / rented flag (1 record = 1 unit).
ensureColumn('bikes', 'color', 'TEXT');
ensureColumn('bikes', 'security_no', 'TEXT');
ensureColumn('bikes', 'rented', 'INTEGER DEFAULT 0');
// Product type: 'rental' | 'lease'（リース＝新車2年契約）.
ensureColumn('bikes', 'product_type', "TEXT DEFAULT 'rental'");
ensureColumn('rentals', 'product_type', "TEXT DEFAULT 'rental'");
// GMO payment: order_id (GMO OrderID), payment_status ('pending'|'paid'|'failed';
// NULL on legacy/admin rows = treated as paid), amount charged.
ensureColumn('rentals', 'order_id', 'TEXT');
ensureColumn('rentals', 'payment_status', 'TEXT');
ensureColumn('rentals', 'amount', 'INTEGER');
// Membership: how the customer bought a bike at a shop (registered by staff in
// the admin). '' = never bought, 'noins' = bought without insurance,
// 'ins' = bought with insurance. Drives the member rank together with rentals.
ensureColumn('users', 'purchase_type', 'TEXT');
ensureColumn('users', 'purchase_at', 'TEXT');
// Reception store postal code (郵便番号) — used for address lookup in the admin.
ensureColumn('stores', 'postal_code', 'TEXT');
// Per-bike terms / plan description (separate from the global login terms) and
// TS bicycle-insurance expiry. Shown from the bike detail & certificate screens.
ensureColumn('bikes', 'bike_terms', 'TEXT');
ensureColumn('bikes', 'plan_desc', 'TEXT');
ensureColumn('bikes', 'ts_insurance', 'TEXT');
// Password (re)set links: emailed for 「パスワードを忘れた方」 and to members
// created at a shop terminal, who start with no usable password.
ensureColumn('users', 'reset_token', 'TEXT');
ensureColumn('users', 'reset_expires', 'TEXT');
// Where the application came from: '' = the app, 'kiosk' = a shop iPad.
// welcome_sent stamps the one completion email sent for kiosk applications.
ensureColumn('rentals', 'channel', 'TEXT');
ensureColumn('rentals', 'welcome_sent', 'TEXT');

// ----- privacy: purge stored ID-document photos -----
// The ID-photo feature was removed for security reasons: identity is checked in
// person at the shop and no image is captured or kept. Wipe anything older
// installs stored so the data does not linger in backups or the admin.
{
  const cols = db.prepare('PRAGMA table_info(rentals)').all().map((c) => c.name);
  if (cols.includes('id_photo')) {
    const left = db.prepare("SELECT COUNT(*) c FROM rentals WHERE id_photo IS NOT NULL AND id_photo<>''").get().c;
    if (left) {
      db.prepare("UPDATE rentals SET id_photo='' WHERE id_photo IS NOT NULL AND id_photo<>''").run();
      console.log('[privacy] cleared ' + left + ' stored ID-document photo(s)');
    }
  }
}

// ----- first-run seeding -----
const seedBikes = db.transaction(() => {
  const ins = db.prepare(`INSERT INTO bikes
    (id,name,emoji,spec_short,spec_long,price_monthly,frame_no,insurance,color,security_no,rented,product_type,note,photos)
    VALUES (@id,@name,@emoji,@spec_short,@spec_long,@price_monthly,@frame_no,@insurance,@color,@security_no,@rented,@product_type,@note,@photos)`);
  for (const b of SEED_BIKES) ins.run(b);
});
if (db.prepare('SELECT COUNT(*) c FROM bikes').get().c === 0) seedBikes();

const seedNews = db.transaction(() => {
  const ins = db.prepare('INSERT INTO news (id,date,title,body,target) VALUES (@id,@date,@title,@body,@target)');
  for (const n of SEED_NEWS) ins.run(n);
});
if (db.prepare('SELECT COUNT(*) c FROM news').get().c === 0) seedNews();

const seedTerms = db.transaction(() => {
  const ins = db.prepare('INSERT OR IGNORE INTO terms (lang,text) VALUES (?,?)');
  for (const [lang, text] of Object.entries(SEED_TERMS)) ins.run(lang, text);
});
seedTerms();

const seedStores = db.transaction(() => {
  const ins = db.prepare('INSERT INTO stores (id,name,address,phone,hours,holiday) VALUES (@id,@name,@address,@phone,@hours,@holiday)');
  for (const s of SEED_STORES) ins.run(s);
});
if (db.prepare('SELECT COUNT(*) c FROM stores').get().c === 0) seedStores();

// Admin password (hashed) — seeded once; when the ADMIN_PASSWORD env var is
// explicitly set, it is the source of truth and overrides the stored hash on
// boot (so operators can rotate the password from the host's env settings).
{
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get('admin_password_hash');
  if (!row) {
    db.prepare('INSERT INTO settings (key,value) VALUES (?,?)').run(
      'admin_password_hash',
      bcrypt.hashSync(config.adminPassword, 10),
    );
  } else if (process.env.ADMIN_PASSWORD && !bcrypt.compareSync(config.adminPassword, row.value)) {
    db.prepare('UPDATE settings SET value=? WHERE key=?').run(
      bcrypt.hashSync(config.adminPassword, 10),
      'admin_password_hash',
    );
    console.log('[admin] password updated from ADMIN_PASSWORD env');
  }
}

// Member-rank benefits (会員ランクの特典). Editable in the admin; seeded once so
// the app always has something to show.
{
  const seedBenefits = {
    rank_benefit_bronze:
      '・新着情報やキャンペーンのお知らせをお届けします。\n・レンタル・リースのお申し込みがいつでも可能です。',
    rank_benefit_silver:
      '・点検・整備の優先受付。\n・消耗品（タイヤ・チューブ等）の交換工賃を割引。\n・ブロンズ会員の特典もすべてご利用いただけます。',
    rank_benefit_gold:
      '・点検・整備の優先受付（最優先）。\n・修理工賃の割引率アップ。\n・盗難・事故時の保険サポート窓口をご利用いただけます。\n・シルバー会員の特典もすべてご利用いただけます。',
  };
  const ins = db.prepare('INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)');
  for (const [k, v] of Object.entries(seedBenefits)) ins.run(k, v);
}

// Demo user for the app — always available (email pre-verified so no confirmation needed).
if (!db.prepare('SELECT 1 FROM users WHERE member_id=?').get('demo')) {
  db.prepare(
    'INSERT INTO users (member_id,email,password_hash,email_verified,created_at) VALUES (?,?,?,1,?)',
  ).run('demo', 'demo@vianova.example', bcrypt.hashSync('Demo2026', 10), new Date().toISOString());
}

module.exports = db;
