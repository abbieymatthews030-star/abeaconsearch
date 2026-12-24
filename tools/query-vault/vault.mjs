import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync, createHash, randomBytes, webcrypto } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = join(process.env.LOCALAPPDATA, 'ABeaconVault');
const file = join(root, 'credentials.dpapi');
const mode = process.argv[2];
function dpapi(action, bytes) {
  const script =
    'Add-Type -AssemblyName System.Security; $data=[Convert]::FromBase64String([Console]::In.ReadToEnd()); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::' +
    action +
    '($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))';
  return Buffer.from(
    execFileSync(
      join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { input: bytes.toString('base64'), windowsHide: true, encoding: 'utf8' },
    ).trim(),
    'base64',
  );
}
if (mode === 'init') {
  const pair = generateKeyPairSync('rsa', { modulusLength: 3072 });
  const token = randomBytes(32).toString('hex');
  const key = pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  writeFileSync(file, dpapi('Protect', Buffer.from(JSON.stringify({ token, key }))), {
    flag: 'wx',
  });
  const vars = {
    VAULT_PUBLIC_KEY: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    VAULT_TOKEN_HASH: createHash('sha256').update(token).digest('base64'),
  };
  writeFileSync(join(root, 'public.json'), JSON.stringify(vars), { flag: 'wx' });
}
const db = new DatabaseSync(join(root, 'queries.sqlite'));
db.exec(
  'PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, created INTEGER NOT NULL, envelope TEXT NOT NULL); CREATE INDEX IF NOT EXISTS expiry ON events(created);',
);
db.prepare('DELETE FROM events WHERE created <= ?').run(Date.now() - 30 * 86400000);
if (mode === 'sync' || mode === 'recent' || mode === 'verify') {
  const { token, key } = JSON.parse(dpapi('Unprotect', readFileSync(file)).toString());
  const subtle = webcrypto.subtle;
  const privateKey = await subtle.importKey(
    'pkcs8',
    Buffer.from(key, 'base64'),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['unwrapKey'],
  );
  async function open(row) {
    const data = JSON.parse(row.envelope);
    const aes = await subtle.unwrapKey(
      'raw',
      Buffer.from(data.key, 'base64'),
      privateKey,
      'RSA-OAEP',
      'AES-GCM',
      false,
      ['decrypt'],
    );
    const plain = await subtle.decrypt(
      { name: 'AES-GCM', iv: Buffer.from(data.iv, 'base64') },
      aes,
      Buffer.from(data.body, 'base64'),
    );
    const event = JSON.parse(Buffer.from(plain).toString());
    if (event.at !== row.created) throw Error('Invalid timestamp');
    return event;
  }
  if (mode === 'sync') {
    const insert = db.prepare('INSERT OR IGNORE INTO events VALUES (?,?,?)');
    for (let n = 0; n < 100; n++) {
      const ack = db.prepare('SELECT coalesce(max(id),0) AS id FROM events').get().id;
      const response = await fetch('https://abeaconsearch.com/_vault/pull', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
        headers: { authorization: 'Bearer ' + token, 'x-vault-ack': String(ack) },
      });
      if (!response.ok) throw Error('Sync HTTP ' + response.status);
      const rows = await response.json();
      if (!rows.length) break;
      for (const row of rows) await open(row);
      db.exec('BEGIN IMMEDIATE');
      for (const row of rows) insert.run(row.id, row.created, row.envelope);
      db.exec('COMMIT');
    }
  } else {
    for (const row of db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 20').all()) {
      const event = await open(row);
      if (mode === 'recent') process.stdout.write(JSON.stringify(event) + '\n');
    }
  }
}
process.stdout.write(
  JSON.stringify(
    db.prepare('SELECT count(*) AS records, max(created) AS latest FROM events').get(),
  ) + '\n',
);
db.close();
