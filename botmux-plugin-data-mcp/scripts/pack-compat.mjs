import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const output = resolve(process.argv[2] || '.');
const temp = mkdtempSync(join(tmpdir(), 'data-mcp-plugin-pack-'));
try {
  mkdirSync(output, { recursive: true });
  cpSync(join(root, 'dist'), join(temp, 'dist'), { recursive: true });
  const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  packageJson.name = '@ksher/plugin-data-mcp';
  const distManifest = JSON.parse(readFileSync(join(temp, 'dist', 'package.json'), 'utf8'));
  distManifest.name = packageJson.name;
  writeFileSync(join(temp, 'dist', 'package.json'), JSON.stringify(distManifest, null, 2) + '\n');
  writeFileSync(join(temp, 'package.json'), JSON.stringify(packageJson, null, 2) + '\n');
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', output], { cwd: temp, stdio: 'inherit' });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
