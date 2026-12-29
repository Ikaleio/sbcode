import { join } from 'node:path';

const hashes = new Map([
  ['darwin-arm64', '3f52dfa9246041c054f5014f43662e0823c25ad4a0e61401c878ad15b7863e27'],
  ['linux-arm64', 'e406d329edfec0a7c14b97acfce69c58365a4c709c8b682f1b4f71c0988d8ea1'],
  ['linux-x64', 'a65a8c81e51dbc4d4f492c737b0a0c635444107748bfb470b04819932dde79eb'],
  ['win32-arm64', 'b0717912547d5ec7c1cf02ab61543fe1034ac6d1e91a4bba96d317cab5b9fe42'],
  ['win32-x64', '8f4c3878c8da9a5a599c23294fd585ab3c4269a4ec140cf18b7904cdca132a48'],
]);

export function distribution(os: string = process.platform, arch: string = process.arch) {
  const sha256 = hashes.get(`${os}-${arch}`);
  if (!sha256) throw Error(`Unsupported platform: ${os}-${arch}`);
  const name =
    os === 'win32'
      ? `PowerShell-7.7.1-win-${arch}.zip`
      : `powershell-7.7.1-${os === 'darwin' ? 'osx' : 'linux'}-${arch}.tar.gz`;
  return { url: `https://github.com/PowerShell/PowerShell/releases/download/v7.7.1/${name}`, sha256 };
}

export const runtimeFor = (target: string) => join(import.meta.dir, '.runtime', `pwsh-7.7.1-${target}`);
export const runtime = runtimeFor(`${process.platform}-${process.arch}`);
export const pwsh = join(runtime, process.platform === 'win32' ? 'pwsh.exe' : 'pwsh');
