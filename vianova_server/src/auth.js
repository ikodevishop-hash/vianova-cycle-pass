'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('./config');

// Persist a JWT secret so tokens survive restarts.
const secretPath = path.join(config.dataDir, '.jwt_secret');
let SECRET;
try {
  SECRET = fs.readFileSync(secretPath, 'utf8');
} catch {
  SECRET = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(secretPath, SECRET, { mode: 0o600 });
}

const signUser = (memberId) => jwt.sign({ kind: 'user', sub: memberId }, SECRET, { expiresIn: '60d' });
const signAdmin = () => jwt.sign({ kind: 'admin' }, SECRET, { expiresIn: '12h' });

function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}

function authUser(req, res, next) {
  try {
    const p = jwt.verify(bearer(req), SECRET);
    if (p.kind !== 'user') throw new Error('wrong kind');
    req.memberId = p.sub;
    next();
  } catch {
    res.status(401).json({ error: 'AUTH_REQUIRED' });
  }
}

function authAdmin(req, res, next) {
  try {
    const p = jwt.verify(bearer(req), SECRET);
    if (p.kind !== 'admin') throw new Error('wrong kind');
    next();
  } catch {
    res.status(401).json({ error: 'ADMIN_AUTH_REQUIRED' });
  }
}

// Shop terminal (店頭申込の iPad). The token carries a tag derived from the
// current kiosk password, so changing STORE_KIOSK_PASSWORD signs out every
// registered terminal at once.
const kioskTag = () =>
  crypto.createHash('sha256').update('kiosk:' + config.kioskPassword).digest('hex').slice(0, 12);
const signKiosk = (storeId) => jwt.sign({ kind: 'kiosk', store: storeId, tag: kioskTag() }, SECRET, { expiresIn: '180d' });

function authKiosk(req, res, next) {
  try {
    if (!config.kioskPassword) throw new Error('kiosk disabled');
    const p = jwt.verify(bearer(req), SECRET);
    if (p.kind !== 'kiosk' || p.tag !== kioskTag()) throw new Error('wrong kind');
    req.kioskStoreId = p.store;
    next();
  } catch {
    res.status(401).json({ error: 'KIOSK_AUTH_REQUIRED' });
  }
}

const newToken = () => crypto.randomBytes(24).toString('hex');

module.exports = { signUser, signAdmin, signKiosk, authUser, authAdmin, authKiosk, newToken };
