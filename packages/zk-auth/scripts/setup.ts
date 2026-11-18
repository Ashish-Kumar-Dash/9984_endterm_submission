/**
 * scripts/setup.ts
 *
 * One-shot trusted setup for the PolicyAuth circuit.
 *
 * Run with:
 *   pnpm --filter @acl/zk-auth setup
 * or directly:
 *   node --experimental-vm-modules scripts/setup.ts
 *
 * Prerequisites:
 *   pnpm install   (installs circom via npx / global)
 *   pnpm add -D @iden3/circom  or circom available via npx
 */

import { execFileSync } from 'node:child_process';
import { createWriteStream, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { get as httpsGet } from 'node:https';
import { get as httpGet } from 'node:http';
import { pipeline } from 'node:stream/promises';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const artifactsDir = join(root, 'artifacts');
const circuitFile = join(root, 'circuit', 'auth.circom');

// ─── helpers ────────────────────────────────────────────────────────────────

function log(msg: string): void {
  process.stdout.write(`[setup] ${msg}\n`);
}

function exec(cmd: string, args: string[]): void {
  log(`> ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { stdio: 'inherit', cwd: root });
}

/** Download a URL to a local path using node:https / node:http. */
async function download(url: string, dest: string): Promise<void> {
  if (existsSync(dest)) {
    log(`${dest} already exists – skipping download.`);
    return;
  }
  log(`Downloading ${url} → ${dest}`);
  const getter = url.startsWith('https') ? httpsGet : httpGet;
  await new Promise<void>((resolve, reject) => {
    getter(url, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`HTTP ${res.statusCode ?? 'unknown'} for ${url}`));
        return;
      }
      const out = createWriteStream(dest);
      pipeline(res, out).then(resolve).catch(reject);
    }).on('error', reject);
  });
}

// ─── main ────────────────────────────────────────────────────────────────────

mkdirSync(artifactsDir, { recursive: true });

// 1. Download powers of tau
const ptauUrl = 'https://hermez.s3-eu-west-1.amazonaws.com/powersOfTau28_hez_final_15.ptau';
const ptauPath = join(artifactsDir, 'pot15_final.ptau');
await download(ptauUrl, ptauPath);

// 2. Compile circuit with circom (use npx so no global install is needed)
log('Compiling circuit…');
exec('npx', [
  'circom',
  circuitFile,
  '--r1cs',
  '--wasm',
  '--sym',
  '-l', join(root, 'node_modules'),
  '-o', artifactsDir,
]);

// 3. Groth16 trusted setup (phase 2)
const r1csPath = join(artifactsDir, 'auth.r1cs');
const zkey0Path = join(artifactsDir, 'auth_0000.zkey');
log('Running groth16 setup…');
exec('npx', ['snarkjs', 'groth16', 'setup', r1csPath, ptauPath, zkey0Path]);

// 4. Beacon contribution (makes the zkey final without interactive MPC)
const zkeyFinalPath = join(artifactsDir, 'auth_final.zkey');
const beaconHex = '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';
log('Applying beacon contribution…');
exec('npx', [
  'snarkjs', 'zkey', 'beacon',
  zkey0Path,
  zkeyFinalPath,
  beaconHex,
  '10',
  '-n', 'PolicyAuth final',
]);

// 5. Export verification key
const vkeyPath = join(artifactsDir, 'verification_key.json');
log('Exporting verification key…');
exec('npx', ['snarkjs', 'zkey', 'export', 'verificationkey', zkeyFinalPath, vkeyPath]);

log('✓ Setup complete. Artifacts in ' + artifactsDir);
