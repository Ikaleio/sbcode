import * as fs from 'node:fs';
import * as path from 'node:path';
import { distribution } from './runtime';

const target = process.argv[2] ?? `${process.platform}-${process.arch}`;
const [os, arch] = target.split('-');
if (!os || !arch || target !== `${os}-${arch}`) throw Error('Expected os-arch');
distribution(os, arch);
const dist = path.join(import.meta.dir, 'dist');
fs.mkdirSync(dist, { recursive: true });
const dir = fs.mkdtempSync(path.join(dist, 'build-'));
const app = path.join(dir, 'sbcode');
try {
  fs.mkdirSync(app);
  for (const file of [
    'LICENSE',
    'package.json',
    'bun.lock',
    'tsconfig.json',
    'runtime.ts',
    'setup.ts',
    'bundle.ts',
    'tui.ts',
    'terminal.ts',
    'i18n.ts',
    'agent.ts',
    'tools.ts',
    'sbcode.md',
    'runner.ps1',
    'powershell.ts',
    'powershell.sb',
    'linux.ts',
    'windows.ts',
    'agy.sb',
    'gate.js',
  ]) {
    fs.copyFileSync(path.join(import.meta.dir, file), path.join(app, file));
  }
  const bun = process.execPath;
  await Bun.$`${bun} install --production --frozen-lockfile --ignore-scripts --os=${os} --cpu=${arch} --backend=copyfile`.cwd(
    app,
  );
  const native = path.join(app, 'node_modules', '@oh-my-pi', `pi-natives-${target}`);
  if (!fs.readdirSync(native).some((file) => file.endsWith('.node')))
    throw Error('Missing omp native module');
  await Bun.$`${bun} setup.ts ${target}`.cwd(app);
  const archive = `sbcode-${target}.tar.gz`;
  // Preserve private runtime modes without carrying the packager's uid into root-owned installs.
  const flags = ['--owner=0', '--group=0', '--numeric-owner'];
  if (process.platform === 'darwin') flags.push('--no-xattrs', '--no-mac-metadata');
  await Bun.$`tar ${flags} -czf ${archive} sbcode`.cwd(dir).env({ ...process.env, COPYFILE_DISABLE: '1' });
  fs.renameSync(path.join(dir, archive), path.join(dist, archive));
  console.log(`dist/${archive}`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
