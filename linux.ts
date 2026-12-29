import { dlopen, ptr } from 'bun:ffi';
import { constants, fstatSync, openSync } from 'node:fs';

export function linuxCommand(
  exe: string,
  args: string[],
  root: string,
  temp: string,
  _env: Record<string, string>,
): string[] {
  // Do not load the workspace's bunfig, preloads, macros or .env before confinement.
  return [
    process.execPath,
    '--cwd=/',
    '--config=/dev/null',
    '--no-env-file',
    '--no-macros',
    '--no-install',
    import.meta.path,
    root,
    temp,
    exe,
    ...args,
  ];
}

// Classic BPF over struct seccomp_data. Landlock doesn't mediate chmod, chown,
// timestamps, xattrs or filesystem ioctls. Deny those even inside scratch space:
// seccomp cannot safely dereference path arguments or resolve file descriptors.
function seccomp(x64: boolean, abi: number) {
  const load = 0x20,
    eq = 0x15,
    ge = 0x35,
    bits = 0x45,
    ret = 0x06;
  const allow = 0x7fff0000,
    deny = 0x50001,
    unsupported = 0x50026; // EPERM, ENOSYS
  const words: number[] = [];
  function emit(op: number, value: number, yes = 0, no = 0) {
    words.push(op | (yes << 16) | (no << 24), value);
  }
  function match(value: number, action: number, op = eq) {
    emit(op, value, 0, 1);
    emit(ret, action);
  }
  emit(load, 4); // arch: reject compat ABIs
  emit(eq, x64 ? 0xc000003e : 0xc00000b7, 1);
  emit(ret, 0x80000000); // KILL_PROCESS
  emit(load, 0); // syscall number
  match(470, unsupported, ge); // unknown future calls and x32
  for (const nr of [425, 426, 427, 435]) match(nr, unsupported); // io_uring, clone3 (use clone)
  for (const nr of [
    ...(x64
      ? [
          90,
          91,
          92,
          93,
          94,
          260,
          268, // chmod, chown families
          132,
          235,
          261,
          280, // utime family
          188,
          189,
          190,
          197,
          198,
          199, // set/remove xattr
          101,
          311,
          321,
          304, // ptrace, process_vm_writev, bpf, open_by_handle_at
          155,
          161,
          163,
          165,
          166,
          179,
          272,
          308, // root/mount changes, acct, quota, namespaces
        ]
      : [
          52,
          53,
          54,
          55,
          88, // chmod, chown, utimensat
          5,
          6,
          7,
          14,
          15,
          16, // set/remove xattr
          117,
          271,
          280,
          265, // ptrace, process_vm_writev, bpf, open_by_handle_at
          41,
          51,
          89,
          40,
          39,
          60,
          97,
          268, // root/mount changes, acct, quota, namespaces
        ]),
    428,
    429,
    430,
    431,
    432,
    433,
    442,
    467, // new mount API
    438,
    443,
    452,
    463,
    466,
    469, // pidfd_getfd, quotactl_fd, fchmodat2, *xattrat, file_setattr
  ])
    match(nr, deny);

  function argument(nr: number, index: number, values: number[], action: number, op = eq) {
    emit(eq, nr, 0, 2 + 2 * values.length);
    emit(load, 16 + 8 * index); // low 32 bits on little-endian Linux
    for (const value of values) match(value, action, op);
    emit(ret, action === allow ? deny : allow);
  }
  argument(x64 ? 56 : 220, 0, [0x7e020000], deny, bits); // clone(CLONE_NEW*)
  argument(x64 ? 72 : 25, 1, [1036, 1038], deny); // fcntl(F_SET_*RW_HINT)
  // Only terminal queries, bytes available, nonblocking and close-on-exec flags.
  argument(x64 ? 16 : 29, 1, [0x5401, 0x5413, 0x541b, 0x5421, 0x5450, 0x5451], allow);
  // Older kernels cannot isolate filesystem UNIX sockets (including fd passing).
  if (abi < 9) {
    argument(x64 ? 41 : 198, 0, [1], deny); // socket(AF_UNIX)
    // Stream pairs are already connected; datagram pairs can address other sockets.
    argument(x64 ? 53 : 199, 1, [1, 0x801, 0x80001, 0x80801], allow); // SOCK_STREAM [+ NONBLOCK/CLOEXEC]
  }
  emit(ret, allow);

  // struct sock_fprog followed by its sock_filter array, kept alive as one buffer.
  const program = new Uint32Array(4 + words.length);
  program[0] = words.length / 2;
  new BigUint64Array(program.buffer)[1] = BigInt(ptr(program, 16));
  program.set(words, 4);
  return program;
}

if (import.meta.main) {
  const x64 = process.arch === 'x64';
  if (process.platform !== 'linux' || (!x64 && process.arch !== 'arm64'))
    throw Error('Linux sandbox requires Linux x64 or arm64.');
  const [, , root, temp, ...args] = process.argv;
  const { syscall, prctl, execv } = dlopen('libc.so.6', {
    syscall: { args: ['i32', 'i64', 'i64', 'i64', 'i64'], returns: 'i32' },
    prctl: { args: ['i32', 'i64', 'ptr', 'i64', 'i64'], returns: 'i32' },
    execv: { args: ['ptr', 'ptr'], returns: 'i32' },
  }).symbols;
  function check(result: number, operation: string) {
    if (result < 0) throw Error(`Linux sandbox: ${operation} failed; refusing to execute.`);
    return result;
  }
  const abi = syscall(444, 0, 0, 1, 0); // LANDLOCK_CREATE_RULESET_VERSION
  if (abi < 3)
    throw Error('Linux sandbox requires enabled Landlock ABI 3+ (Linux 6.2+) including truncate protection.');
  const write = 1 << 1,
    truncate = 1 << 14;
  const mutations = write | 0x7ff0; // REMOVE_*, MAKE_*, REFER, TRUNCATE
  const handled = mutations | (abi >= 5 ? 1 << 15 : 0) | (abi >= 9 ? 1 << 16 : 0); // IOCTL_DEV, RESOLVE_UNIX
  const attr = new Uint32Array([handled, 0, 0, 0, abi >= 6 ? 3 : 0, 0]); // scope abstract sockets and signals
  const rules = check(syscall(444, ptr(attr), abi >= 6 ? 24 : 8, 0, 0), 'landlock_create_ruleset');
  function grant(path: string, access: number, directory: boolean) {
    const fd = openSync(path, 0x200000 | constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0)); // O_PATH
    if (!directory) {
      const stat = fstatSync(fd);
      if (!stat.isCharacterDevice() || stat.rdev !== 0x103) throw Error('Linux sandbox: invalid /dev/null.');
    }
    const rule = new Uint32Array([access, 0, fd]); // packed landlock_path_beneath_attr
    check(syscall(445, rules, 1, ptr(rule), 0), 'landlock_add_rule');
  }
  grant(temp, mutations & ~((1 << 6) | (1 << 11)), true); // no device nodes
  grant('/dev/null', write | truncate, false);

  const head = 8 * (args.length + 1);
  const argv = Buffer.alloc(head + args.reduce((n, s) => n + Buffer.byteLength(s) + 1, 0));
  let offset = head;
  for (const [i, arg] of args.entries()) {
    argv.writeBigUInt64LE(BigInt(ptr(argv, offset)), 8 * i);
    offset += argv.write(arg, offset) + 1;
  }
  const filter = seccomp(x64, abi);
  process.chdir(root);
  // Only the calling thread survives execv. Inherit stdio, never Bun's other fds.
  check(syscall(436, 3, 0xffffffff, 6, 0), 'close_range(UNSHARE | CLOEXEC)');
  check(syscall(x64 ? 302 : 261, 0, 4, ptr(new BigUint64Array(2)), 0), 'disable core dumps');
  check(prctl(38, 1, null, 0, 0), 'PR_SET_NO_NEW_PRIVS');
  check(
    syscall(x64 ? 126 : 91, ptr(new Uint32Array([0x20080522, 0])), ptr(new Uint32Array(6)), 0, 0),
    'capset',
  );
  check(syscall(446, rules, 0, 0, 0), 'landlock_restrict_self');
  check(prctl(22, 2, filter, 0, 0), 'PR_SET_SECCOMP');
  check(execv(ptr(argv, head), argv), `execv(${args[0]})`);
}
