import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';

const url = 'https://registry.npmjs.org/@microsoft/mxc-sdk/-/mxc-sdk-1.3.0.tgz';
const sha512 = 'E8JQKWf3D5E82lvrNF6UiCyR5NDjK7jXOokg7zZWWGmDhLTHZJ1K67Xr7XKgpfWimKEn82UJDPPHqca2WWzQ2Q==';
const executor = 'wxc-exec.exe';

export async function installWindowsGuard(base: string, arch: string) {
  if (arch !== 'x64' && arch !== 'arm64') throw Error(`Unsupported MXC architecture: ${arch}`);
  const res = await fetch(url);
  if (!res.ok) throw Error(`MXC download: ${res.status}`);
  const data = await res.arrayBuffer();
  if (new Bun.CryptoHasher('sha512').update(data).digest('base64') !== sha512)
    throw Error('MXC archive checksum mismatch');

  // ProcessContainer uses Windows' processmodel.dll, not the SDK FFI or WSLC binaries.
  const binary = `package/bin/${arch}/${executor}`;
  const license = 'package/LICENSE.md';
  const files = await new Bun.Archive(data).files([binary, license]);
  const exe = files.get(binary);
  const notice = files.get(license);
  if (!exe || !notice) throw Error('Missing MXC executor or license in archive');
  const dir = join(base, 'mxc');
  mkdirSync(dir, { recursive: true });
  await Bun.write(join(dir, 'LICENSE.md'), notice);
  await Bun.write(join(dir, executor), exe);
}

// MXC passes this command line directly to CreateProcessW, not cmd.exe. Double
// backslashes before embedded quotes and the closing quote, then escape quotes.
function quote(arg: string) {
  return `"${arg.replace(/\\+(?="|$)/g, '$&$&').replaceAll('"', '\\"')}"`;
}

export function windowsCommand(
  exe: string,
  args: string[],
  root: string,
  temp: string,
  env: Record<string, string>,
): string[] {
  const runtime = win32.dirname(exe);
  // An explicit MXC environment must include SYSTEMROOT and LOCALAPPDATA. Never
  // merge the default user profile block back into the sanitized environment.
  const vars = new Map<string, string>();
  for (const [name, value] of Object.entries(env)) vars.set(name.toUpperCase(), value);
  const system = vars.get('SYSTEMROOT') || vars.get('WINDIR') || process.env.SystemRoot;
  if (!system) throw Error('MXC requires SystemRoot');
  vars.set('SYSTEMROOT', system);
  vars.set('LOCALAPPDATA', temp);

  const readonly = new Set([root, runtime, args.at(-1)!, system]);
  for (const key of [
    'PROGRAMFILES',
    'PROGRAMFILES(X86)',
    'DOTNET_ROOT',
    'JAVA_HOME',
    'GOROOT',
    'RUSTUP_HOME',
    'PATH',
    'PSMODULEPATH',
    'INCLUDE',
    'LIB',
    'LIBPATH',
  ]) {
    for (const entry of vars.get(key)?.split(';') ?? []) {
      const dir = win32.normalize(entry.trim().replace(/^"(.*)"$/, '$1'));
      if (/^[a-z]:\\/i.test(dir) && existsSync(dir)) readonly.add(dir);
    }
  }

  // Stable MXC 1.0.0 one-shot request. Keep the policy outside the writable
  // directory and leave all three standard handles for the PowerShell runner.
  const config = win32.join(win32.dirname(temp), 'mxc.json');
  const request = {
    version: '1.0.0',
    containment: 'processcontainer',
    fallback: { allowDaclMutation: false },
    process: {
      commandLine: [exe, ...args].map(quote).join(' '),
      cwd: root,
      env: Array.from(vars, ([name, value]) => `${name}=${value}`),
      inheritDefaultEnv: false,
      timeout: 0,
    },
    filesystem: { readonlyPaths: [...readonly], readwritePaths: [temp] },
    network: { egress: { default: 'allow' }, ingress: { default: 'allow', hostLoopback: 'allow' } },
    // PowerShell and native tools can require Win32k during DLL initialization.
    ui: { disable: false },
    processContainer: { ui: { isolation: 'container' } },
  };
  writeFileSync(config, JSON.stringify(request), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return [win32.join(runtime, 'mxc', executor), config];
}
