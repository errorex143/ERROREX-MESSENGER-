#!/usr/bin/env node
/**
 * Local Cloudflare Dev Launcher (AI Studio & Localhost Compatible)
 *
 * Accepts `--port` and `--host` / `--ip` forwarded by `npm run dev --port 3000 --host 0.0.0.0`,
 * translates `--host` to Wrangler's `--ip` flag (preventing duplicate `--port` / unknown `--host` errors),
 * ensures `dist/` and local D1 migrations exist, and runs `wrangler dev --local`.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);

function getFlag(names, fallback) {
  for (const name of names) {
    const idx = args.indexOf(`--${name}`);
    if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('-')) {
      return args[idx + 1];
    }
    const eq = args.find(a => a.startsWith(`--${name}=`));
    if (eq) return eq.slice(name.length + 3);
  }
  return fallback;
}

const port = String(getFlag(['port'], process.env.PORT || '3000'));
const ip = String(getFlag(['ip', 'host'], '0.0.0.0'));
const skipBuild = args.includes('--skip-build') && fs.existsSync(path.resolve('dist/index.html'));

const nodeBin = process.execPath;
const viteBin = path.resolve('node_modules/vite/bin/vite.js');
const wranglerBin = path.resolve('node_modules/wrangler/bin/wrangler.js');

if (!skipBuild) {
  execFileSync(nodeBin, [viteBin, 'build'], {
    stdio: 'inherit'
  });
}

// Auto-apply idempotent local D1 migrations on fresh local state
const d1StateDir = path.resolve('.wrangler/state/v3/d1');
const hasD1State = fs.existsSync(d1StateDir) && fs.readdirSync(d1StateDir).length > 0;
if (!hasD1State) {
  for (const file of ['./migrations_d1/0001_init.sql', './migrations_d1/0002_backups_and_ops.sql']) {
    if (fs.existsSync(path.resolve(file))) {
      execFileSync(
        nodeBin,
        [wranglerBin, 'd1', 'execute', 'errorex-main-db', '--local', '--file', file],
        { stdio: 'inherit' }
      );
    }
  }
}

const child = spawn(
  nodeBin,
  [wranglerBin, 'dev', '--port', port, '--ip', ip, '--local'],
  {
    stdio: ['ignore', 'inherit', 'inherit']
  }
);

const forwardSignal = signal => {
  if (!child.killed) {
    child.kill(signal);
  }
};

process.on('SIGINT', () => forwardSignal('SIGINT'));
process.on('SIGTERM', () => forwardSignal('SIGTERM'));
process.on('SIGHUP', () => forwardSignal('SIGHUP'));

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
