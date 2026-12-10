#!/usr/bin/env node
/*
 * Verschlüsselt die Klartext-Daten (data/data.json) zu data.enc.json.
 *
 *   node tools/encrypt.mjs data/data.json data.enc.json [--new-salt]
 *
 * Verfahren: PBKDF2-HMAC-SHA256 (1.000.000 Iterationen) -> AES-256-GCM.
 * Das Passwort wird abgefragt (oder aus der Umgebungsvariable POSMF_PASSWORD gelesen).
 * Der Salt wird aus einer vorhandenen data.enc.json übernommen, damit "Auf diesem Gerät merken"
 * nach einem Daten-Update weiter funktioniert. Mit --new-salt (z. B. nach Passwortwechsel) wird ein neuer erzeugt.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pbkdf2Sync, randomBytes, createCipheriv } from 'node:crypto';
import { createInterface } from 'node:readline';

const ITER = 1_000_000;
const AAD = 'posmf-v1';
const MIN_LEN = 16;

const args = process.argv.slice(2).filter(a => !a.startsWith('--'));
const newSalt = process.argv.includes('--new-salt');
const [inFile, outFile] = args;
if (!inFile || !outFile) {
  console.error('Usage: node tools/encrypt.mjs <data/data.json> <data.enc.json> [--new-salt]');
  process.exit(1);
}

function askHidden(question) {
  return new Promise(resolve => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    rl._writeToOutput = s => { if (!muted) rl.output.write(s); };
    rl.question(question, answer => { rl.close(); process.stdout.write('\n'); resolve(answer); });
    muted = true;
  });
}

let password = process.env.POSMF_PASSWORD;
if (!password) {
  password = await askHidden('Password: ');
  const again = await askHidden('Repeat password: ');
  if (password !== again) { console.error('Passwords do not match.'); process.exit(1); }
}
if (password.length < MIN_LEN) {
  console.error(`Password too short: use at least ${MIN_LEN} characters (a long passphrase is best).`);
  process.exit(1);
}

JSON.parse(readFileSync(inFile, 'utf8')); // must be valid JSON

let salt;
if (!newSalt && existsSync(outFile)) {
  try { salt = Buffer.from(JSON.parse(readFileSync(outFile, 'utf8')).salt, 'base64'); } catch { /* new file */ }
}
if (!salt || salt.length !== 16) salt = randomBytes(16);

const iv = randomBytes(12);
const key = pbkdf2Sync(password, salt, ITER, 32, 'sha256');
const cipher = createCipheriv('aes-256-gcm', key, iv);
cipher.setAAD(Buffer.from(AAD));
const ct = Buffer.concat([cipher.update(readFileSync(inFile)), cipher.final()]);
const blob = Buffer.concat([ct, cipher.getAuthTag()]); // WebCrypto expects ciphertext || tag

writeFileSync(outFile, JSON.stringify({
  v: 1, kdf: 'PBKDF2-SHA256', iter: ITER, cipher: 'AES-256-GCM',
  salt: salt.toString('base64'), iv: iv.toString('base64'), ct: blob.toString('base64')
}));
console.log(`OK: ${outFile} written (${blob.length} bytes encrypted, ${newSalt ? 'new' : 'kept/new'} salt).`);
