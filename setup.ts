import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { distribution, runtimeFor } from './runtime';
import { installWindowsGuard } from './windows';

const target = process.argv[2] ?? `${process.platform}-${process.arch}`;
const [os, arch] = target.split('-');
if (!os || !arch || target !== `${os}-${arch}`) throw Error('Expected os-arch');
const { url, sha256 } = distribution(os, arch);
const root = `${import.meta.dir}/.runtime`;
const runtime = runtimeFor(target);
const exe = os === 'win32' ? 'pwsh.exe' : 'pwsh';
if (await Bun.file(`${runtime}/${exe}`).exists()) {
  if (os === 'win32' && !(await Bun.file(`${runtime}/mxc/wxc-exec.exe`).exists()))
    await installWindowsGuard(runtime, arch);
  process.exit(0);
}
mkdirSync(root, { recursive: true, mode: 0o700 });
const dir = mkdtempSync(`${root}/install-`);
try {
  const res = await fetch(url);
  if (!res.ok) throw Error(`PowerShell download: ${res.status}`);
  const data = await res.arrayBuffer();
  if (new Bun.CryptoHasher('sha256').update(data).digest('hex') !== sha256)
    throw Error('PowerShell archive checksum mismatch');
  await new Bun.Archive(data).extract(dir);
  if (!(await Bun.file(`${dir}/${exe}`).exists())) throw Error(`Missing ${exe} in PowerShell archive`);
  if (os !== 'win32') chmodSync(`${dir}/${exe}`, 0o755);
  else await installWindowsGuard(dir, arch);
  renameSync(dir, runtime);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
