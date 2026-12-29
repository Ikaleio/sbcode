import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { linuxCommand } from './linux';
import { windowsCommand } from './windows';
import { pwsh, runtime } from './runtime';

const searchPath = [
  runtime,
  ...(process.env.PATH ?? '').split(path.delimiter).filter((p) => path.isAbsolute(p)),
];
const systemBin = searchPath.indexOf('/usr/bin');
if (process.platform === 'darwin' && systemBin >= 0) {
  // Apple's /usr/bin shims try to update xcrun's per-user cache outside our sandbox.
  const dev = Bun.spawnSync(['/usr/bin/xcode-select', '--print-path'], { stderr: 'ignore' });
  if (dev.success) searchPath.splice(systemBin, 0, path.join(dev.stdout.toString().trim(), 'usr/bin'));
}
const shellPath = searchPath.join(path.delimiter);

function command(root: string, temp: string, env: Record<string, string>) {
  const args = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-File',
    path.join(import.meta.dir, 'runner.ps1'),
  ];
  switch (process.platform) {
    case 'darwin': {
      const home = os.homedir();
      const params = {
        TEMP: temp,
        SSH: path.join(home, '.ssh'),
        GEMINI: path.join(home, '.gemini'),
        KEYCHAINS: path.join(home, 'Library/Keychains'),
        GH: path.join(home, '.config/gh'),
        GPG: path.join(home, '.gnupg'),
        AWS: path.join(home, '.aws'),
      };
      return [
        '/usr/bin/sandbox-exec',
        '-f',
        path.join(import.meta.dir, 'powershell.sb'),
        ...Object.entries(params).flatMap(([k, v]) => ['-D', `${k}=${v}`]),
        pwsh,
        ...args,
      ];
    }
    case 'linux':
      return linuxCommand(pwsh, args, root, temp, env);
    case 'win32':
      return windowsCommand(pwsh, args, root, temp, env);
    default:
      throw Error('No PowerShell sandbox on this platform.');
  }
}

export async function runPowerShell(script: string, root: string, scratch: string, signal: AbortSignal) {
  if (!script.trim() || script.includes('\0') || script.length > 128000)
    throw Error('Expected a PowerShell script of up to 128000 characters.');
  signal.throwIfAborted();
  const dir = fs.mkdtempSync(path.join(scratch, 'run-'));
  const temp = path.join(dir, 'temp');
  try {
    fs.mkdirSync(temp, { mode: 0o700 });
    const env: Record<string, string> = {
      HOME: temp,
      USERPROFILE: temp,
      TMP: temp,
      TEMP: temp,
      TMPDIR: temp,
      XDG_CONFIG_HOME: temp,
      XDG_CACHE_HOME: temp,
      XDG_DATA_HOME: temp,
      DOTNET_CLI_HOME: temp,
      PATH: shellPath,
      PSModulePath: path.join(runtime, 'Modules'),
      POWERSHELL_TELEMETRY_OPTOUT: '1',
      POWERSHELL_UPDATECHECK: 'Off',
      DOTNET_EnableDiagnostics: '0',
      GIT_OPTIONAL_LOCKS: '0',
      PYTHONDONTWRITEBYTECODE: '1',
      NO_COLOR: '1',
      LANG: 'en_US.UTF-8',
    };
    if (process.platform === 'linux') env.DOTNET_SYSTEM_GLOBALIZATION_INVARIANT = '1';
    for (const key of [
      'SystemRoot',
      'WINDIR',
      'ComSpec',
      'PATHEXT',
      'ProgramFiles',
      'ProgramFiles(x86)',
      'ProgramData',
      'SSL_CERT_FILE',
      'SSL_CERT_DIR',
    ]) {
      if (process.env[key]) env[key] = process.env[key]!;
    }
    const child = Bun.spawn(command(root, temp, env), {
      cwd: root,
      env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdin: Buffer.from(script),
      stdout: 'pipe',
      stderr: 'pipe',
      signal,
      timeout: 300000,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
      onExit(proc) {
        if (process.platform === 'win32') return;
        // Descendants must not retain open output pipes or a writable scratch directory.
        try {
          process.kill(-proc.pid, 'SIGKILL');
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
        }
      },
    });
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    signal.throwIfAborted();
    if (code !== 0)
      throw Error(
        `PowerShell exited ${code ?? child.signalCode}: ${[err, out].filter(Boolean).join('\n').trim().slice(0, 32000)}`,
      );
    return { out, err };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
