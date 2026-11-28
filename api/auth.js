import { randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const deriveKey = promisify(scrypt);

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = await deriveKey(password, salt, 64);
  return { salt, hash: hash.toString('hex') };
}

async function verifyPassword(password, user) {
  if (!user.password) return user.pass === password;
  const { salt, hash } = user.password;
  const expected = Buffer.from(hash, 'hex');
  const provided = await deriveKey(password, salt, 64);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

// API Auth — inscription par code d'invitation
const USERS_KEY = 'app_users';
const CODES_KEY  = 'invite_codes';

async function upstash(url, token, command) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  });
  const data = await res.json();
  if (!res.ok || data.error) throw new Error('Stockage indisponible.');
  return data;
}

function parseMap(raw) {
  if (raw == null) return {};
  let val = raw;
  if (typeof val === 'object') return val;
  try { val = JSON.parse(val); } catch { return {}; }
  if (typeof val === 'string') { try { val = JSON.parse(val); } catch { return {}; } }
  return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
}

async function readMap(url, token, key) {
  const { result } = await upstash(url, token, ['GET', key]);
  if (result != null && typeof result !== 'string') throw new Error('Format de stockage invalide.');
  return { raw: result ?? null, values: parseMap(result) };
}

// Redis exécute la comparaison et toutes les écritures en une seule opération.
async function writeMaps(url, token, changes) {
  const script = `
    for i, key in ipairs(KEYS) do
      local current = redis.call('GET', key)
      local offset = (i - 1) * 3
      if ARGV[offset + 1] == 'missing' then
        if current then return 0 end
      elseif current ~= ARGV[offset + 2] then
        return 0
      end
    end
    for i, key in ipairs(KEYS) do
      redis.call('SET', key, ARGV[i * 3])
    end
    return 1
  `;
  const keys = changes.map(([key]) => key);
  const args = changes.flatMap(([, { raw, values }]) => [
    raw === null ? 'missing' : 'present', raw ?? '', JSON.stringify(values),
  ]);
  const { result } = await upstash(url, token, ['EVAL', script, keys.length, ...keys, ...args]);
  return result === 1;
}

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let a = '', b = '';
  for (let i = 0; i < 4; i++) a += chars[randomInt(chars.length)];
  for (let i = 0; i < 4; i++) b += chars[randomInt(chars.length)];
  return `${a}-${b}`;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const url   = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  const adminPassword = process.env.ADMIN_PASSWORD;

  if (!url || !token) return res.status(503).json({ error: 'KV non configuré.' });

  try {
    return await handleAction(req, res, url, token, adminPassword);
  } catch {
    return res.status(503).json({ error: 'Stockage indisponible.' });
  }
}

async function handleAction(req, res, url, token, adminPassword) {
  const action = req.query?.action || (req.body || {}).action;

  // ── POST register ──
  if (req.method === 'POST' && action === 'register') {
    const { code, username, nom, pass, avatar } = req.body || {};
    if (![code, username, nom, pass].every(value => typeof value === 'string' && value.trim()) ||
        code.length > 32 || username.length > 64 || nom.length > 120 || pass.length > 1024 ||
        (avatar != null && (typeof avatar !== 'string' || avatar.length > 32)))
      return res.status(400).json({ error: 'Tous les champs sont obligatoires.' });

    const cleanUser = username.toLowerCase().trim().replace(/[^a-z0-9]/g, '');
    const cleanCode = code.toUpperCase().trim();

    if (!cleanUser || cleanUser.length < 2)
      return res.status(400).json({ error: 'Identifiant invalide (min. 2 caractères, sans accent).' });

    const codeMap = await readMap(url, token, CODES_KEY);
    const codes = codeMap.values;
    if (!Object.hasOwn(codes, cleanCode) || !codes[cleanCode])
      return res.status(400).json({ error: 'Code d\'invitation invalide.' });
    if (codes[cleanCode].used)
      return res.status(400).json({ error: 'Ce code a déjà été utilisé.' });

    const userMap = await readMap(url, token, USERS_KEY);
    const users = userMap.values;
    if (Object.hasOwn(users, cleanUser))
      return res.status(400).json({ error: 'Cet identifiant est déjà pris, choisis-en un autre.' });

    const password = await hashPassword(pass);
    users[cleanUser] = { nom: nom.trim(), password, avatar: avatar || '🙂', createdAt: new Date().toISOString() };

    codes[cleanCode].used   = true;
    codes[cleanCode].usedBy = cleanUser;
    codes[cleanCode].usedAt = new Date().toISOString();
    if (!await writeMaps(url, token, [[USERS_KEY, userMap], [CODES_KEY, codeMap]]))
      return res.status(409).json({ error: 'Les invitations ont changé. Réessaie.' });

    return res.status(200).json({ ok: true, user: { user: cleanUser, nom: nom.trim(), avatar: avatar || '🙂' } });
  }

  // ── POST login (utilisateurs Redis) ──
  if (req.method === 'POST' && action === 'login') {
    const { username, pass } = req.body || {};
    if (typeof username !== 'string' || !username || typeof pass !== 'string' || !pass || pass.length > 1024) return res.status(400).json({ error: 'Données manquantes.' });
    const userMap = await readMap(url, token, USERS_KEY);
    const users = userMap.values;
    const cleanUser = username.toLowerCase().trim();
    const found = Object.hasOwn(users, cleanUser) ? users[cleanUser] : null;
    if (!found || !await verifyPassword(pass, found))
      return res.status(401).json({ error: 'Identifiant ou mot de passe incorrect.' });
    if (!found.password) {
      found.password = await hashPassword(pass);
      delete found.pass;
      if (!await writeMaps(url, token, [[USERS_KEY, userMap]]))
        return res.status(409).json({ error: 'Les comptes ont changé. Réessaie.' });
    }
    return res.status(200).json({ ok: true, user: { user: cleanUser, nom: found.nom, avatar: found.avatar } });
  }

  if (req.method === 'POST' && (action === 'generate' || action === 'codes')) {
    if (!adminPassword)
      return res.status(503).json({ error: 'Administration non configurée.' });

    const { adminPass, label = '' } = req.body || {};
    const provided = Buffer.from(typeof adminPass === 'string' ? adminPass : '');
    const expected = Buffer.from(adminPassword);
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected))
      return res.status(403).json({ error: 'Accès refusé.' });

    const codeMap = await readMap(url, token, CODES_KEY);
    const codes = codeMap.values;
    if (action === 'codes') return res.status(200).json(codes);
    if (typeof label !== 'string' || label.length > 120)
      return res.status(400).json({ error: 'Libellé invalide (120 caractères maximum).' });

    let code;
    do {
      code = generateCode();
    } while (Object.hasOwn(codes, code));
    codes[code] = { used: false, label: label.trim(), createdAt: new Date().toISOString() };
    if (!await writeMaps(url, token, [[CODES_KEY, codeMap]]))
      return res.status(409).json({ error: 'Les invitations ont changé. Réessaie.' });
    return res.status(200).json({ ok: true, code });
  }

  return res.status(405).json({ error: 'Méthode non autorisée.' });
}
