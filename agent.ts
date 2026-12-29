import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { Workspace, type Change } from './tools';
import { t } from './i18n';

const names = ['powershell', 'hashline_edit'] as const;
const prefix = 'mcp_sbcode_';
const allowed = new Set(names.map((name) => prefix + name));
const tools = names.map((name) => {
  const key = name === 'powershell' ? 'command' : 'input';
  const description =
    name === 'powershell'
      ? 'PowerShell 7 scripts, shell pipelines, programs, tests and builds. Project files are read-only. Write temporary output to $env:TEMP. Get-Content path returns hashline anchors.'
      : 'One omp hashline patch. [path#TAG] from Get-Content followed by PUT N.=M: and + lines, or CUT N.=M. New files: [path#NEW] then PUT >$: and + lines.';
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties: { [key]: { type: 'string' } },
      required: [key],
      additionalProperties: false,
    },
  };
});

type Option = { id: string; currentValue: string; options: { name: string; value: string }[] };
type Message = {
  role: 'user' | 'agent' | 'error' | 'tool';
  text: string;
  tool?: string;
  output?: string;
  failed?: boolean;
};
type Phase = 'starting' | 'ready' | 'running' | 'review' | 'stopping' | 'closed';
type Reply = { sessionId?: string; configOptions?: Option[]; stopReason?: string };
type Pending = { resolve: (reply: Reply) => void; reject: (error: Error) => void };
type Call = { name: string; arguments?: Record<string, unknown>; args?: Record<string, unknown> };
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const waitLimit = <T>(promise: Promise<T>, ms: number, message: string) => {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(Error(message)), ms);
  return Promise.race([promise, timeout.promise]).finally(() => clearTimeout(timer));
};

function writeConfig(dir: string, url: string) {
  const config = path.join(dir, 'config');
  const data = path.join(dir, 'antigravity-cli');
  for (const name of [data, path.join(config, 'agents'), path.join(dir, 'room')])
    fs.mkdirSync(name, { recursive: true });
  fs.copyFileSync(path.join(import.meta.dir, 'sbcode.md'), path.join(config, 'agents', 'sbcode.md'));
  const gate = path.join(config, 'gate.js');
  fs.copyFileSync(path.join(import.meta.dir, 'gate.js'), gate);
  const exe = fs.realpathSync(process.execPath);
  if (/["`$%!\r\n]/.test(exe + gate)) throw Error('Unsafe path for agy hook.');
  const command = `"${exe}" --no-env-file "${gate}"`;
  fs.writeFileSync(
    path.join(config, 'hooks.json'),
    JSON.stringify({
      sbcode: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: 5 }] }] },
    }),
  );
  fs.writeFileSync(
    path.join(config, 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        sbcode: {
          serverUrl: url,
          enabledTools: names,
          timeoutSeconds: 330,
          tools: Object.fromEntries(names.map((name) => [name, { eager: true, background: 'off' }])),
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(data, 'settings.json'),
    JSON.stringify({
      agentMode: '',
      allowNonWorkspaceAccess: false,
      toolPermission: 'request-review',
      permissions: {
        allow: names.map((tool) => `mcp(sbcode/${tool})`),
        deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)'],
      },
    }),
  );
  return data;
}

function startAgent(state: string, root: string, url: string) {
  const agy = Bun.which('agy');
  if (!agy) throw Error(t.noAgent);
  const data = writeConfig(state, url);
  const bin = fs.realpathSync(agy);
  const args = [
    bin,
    'acp',
    '--agent',
    'sbcode',
    '--stdio',
    '--disable-telemetry',
    '--include-default-customizations=false',
    '--gemini-dir',
    state,
  ];
  if (process.platform === 'darwin') {
    const params = {
      DATA: data,
      STATE: state,
      PROJECT: root,
      AGY: bin,
      BUN: fs.realpathSync(process.execPath),
      KEYCHAINS: path.join(os.homedir(), 'Library/Keychains'),
      PREFS: path.join(os.homedir(), 'Library/Preferences'),
    };
    args.unshift(
      '/usr/bin/sandbox-exec',
      '-f',
      path.join(import.meta.dir, 'agy.sb'),
      ...Object.entries(params).flatMap(([k, v]) => ['-D', `${k}=${v}`]),
    );
  } else args.push('--sandbox');
  const env: Record<string, string> = { SBCODE_GATE: url + '/gate' };
  for (const key of [
    'HOME',
    'PATH',
    'USER',
    'LANG',
    'LOGNAME',
    'LC_ALL',
    '__CF_USER_TEXT_ENCODING',
    'XPC_FLAGS',
    'XPC_SERVICE_NAME',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'TMP',
    'TEMP',
    'TMPDIR',
    'SystemRoot',
    'WINDIR',
    'ComSpec',
    'USERPROFILE',
    'USERNAME',
    'APPDATA',
    'LOCALAPPDATA',
    'ProgramData',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
  ]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  return Bun.spawn(args, {
    cwd: path.join(state, 'room'),
    env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
    windowsHide: true,
  });
}

function payload(name: string, args: Record<string, unknown> = {}) {
  const key = name === 'powershell' ? 'command' : 'input';
  if (
    !allowed.has(prefix + name) ||
    typeof args[key] !== 'string' ||
    Object.keys(args).some((k) => k !== key && k !== 'toolSummary')
  )
    throw Error('Unexpected tool or argument.');
  return args[key] as string;
}

export class Thread {
  readonly secret = crypto.randomUUID();
  readonly state = {
    title: '',
    phase: 'starting' as Phase,
    options: [] as Option[],
    messages: [] as Message[],
    changes: [] as Change[],
    review: null as Change | null,
  };
  private child?: Bun.Subprocess<'pipe', 'pipe', 'ignore'>;
  private workspace?: Workspace;
  private rpc = new Map<number, Pending>();
  private sequence = 0;
  private session = '';
  private connected = Promise.withResolvers<void>();
  private turn?: AbortController;
  private permits: { name: string; value: string; expires: number }[] = [];
  private approval?: (allow: boolean) => void;
  private busy = false;
  private streaming = false;

  constructor(
    private publish: () => void,
    private readonly reviewRequired = false,
  ) {}
  private options(values?: Option[]) {
    if (!values) return;
    this.state.options = values.filter((o) => o.id === 'model' || o.id === 'thought_level');
    const model = this.state.options.find((o) => o.id === 'model');
    if (model) {
      model.options = model.options.filter((o) => !/orchestrator/i.test(o.value));
      if (!model.options.some((o) => o.value === model.currentValue)) throw Error(t.badModel);
    }
  }
  async open(root: string, origin: string) {
    this.publish();
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), '.sbcode-')));
    const cleanup = () =>
      fs.promises
        .rm(tmp, { recursive: true, force: true, maxRetries: 3 })
        .catch((e) => console.error(`${t.cleanupFailed} ${tmp}: ${e.message}`));
    try {
      const relative = path.relative(root, tmp);
      if (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep)) {
        throw Error(t.tempInProject);
      }
      const state = path.join(tmp, 'agy');
      const scratch = path.join(tmp, 'scratch');
      fs.mkdirSync(scratch);
      this.workspace = new Workspace(root, scratch);
      const p = (this.child = startAgent(state, root, `${origin}/mcp/${this.secret}`));
      p.exited.then((code) => {
        this.close(`${t.agentExited} (${code})`);
        void cleanup();
      });
      const stream = createInterface({ input: Readable.from(p.stdout), crlfDelay: Infinity });
      stream.on('line', (line) => {
        try {
          this.receive(JSON.parse(line));
        } catch (err) {
          this.close(errorText(err));
        }
      });
      stream.on('error', (err) => this.close(err.message));
      await this.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'sbcode', version: '1.0.0' },
        clientCapabilities: {},
      });
      const session = await this.request('session/new', { cwd: path.join(state, 'room'), mcpServers: [] });
      if (!session.sessionId) throw Error('Missing ACP session ID.');
      this.session = session.sessionId;
      this.options(session.configOptions);
      if (!this.state.options.some((o) => o.id === 'model' && o.options.length)) {
        throw Error(t.noModels);
      }
      await waitLimit(this.connected.promise, 12000, t.noTools);
      if (!p.killed && this.state.phase !== 'closed') {
        this.state.phase = 'ready';
        this.publish();
      }
    } catch (err) {
      if (!this.child) await cleanup();
      this.close(errorText(err));
    }
  }
  private write(message: object) {
    const input = this.child!.stdin;
    input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    void input.flush();
  }
  private async request(method: string, params: object) {
    const id = ++this.sequence;
    const response = Promise.withResolvers<Reply>();
    this.rpc.set(id, response);
    try {
      this.write({ id, method, params });
      return await waitLimit(
        response.promise,
        method === 'session/prompt' ? 900000 : 30000,
        `${method} timed out`,
      );
    } finally {
      this.rpc.delete(id);
    }
  }
  private receive(packet: {
    id?: number;
    method?: string;
    error?: { message: string };
    result?: Reply;
    params?: {
      sessionId: string;
      update?: { sessionUpdate: string; name: string; content?: { text?: string }; configOptions?: Option[] };
    };
  }) {
    if (this.state.phase === 'closed') return;
    const { id, method, error, result, params } = packet;
    if (id != null) {
      if (method) {
        if (method === 'session/request_permission') {
          this.write({ id, result: { outcome: { outcome: 'cancelled' } } });
          this.close(t.denied);
        } else this.write({ id, error: { code: -32601, message: 'Client capability denied' } });
      } else if (error) this.rpc.get(id)?.reject(Error(error.message));
      else this.rpc.get(id)?.resolve(result ?? {});
      return;
    }
    if (method !== 'session/update' || !params?.update || (this.session && params.sessionId !== this.session))
      return;
    const u = params.update;
    if (u.sessionUpdate === 'tool_call' && !allowed.has(u.name)) {
      this.close(`${t.blocked}: ${u.name || '?'}`);
    } else if (u.sessionUpdate === 'agent_message_chunk' && u.content?.text) {
      if (!this.streaming) this.state.messages.push({ role: 'agent', text: '' });
      this.streaming = true;
      this.state.messages.at(-1)!.text += u.content.text;
      this.publish();
    } else if (u.sessionUpdate === 'config_option_update') {
      this.options(u.configOptions);
      this.publish();
    }
  }

  async prompt(text: string, config: Record<string, string>) {
    if (this.state.phase !== 'ready' || !text.trim() || text.length > 64000) return;
    if (!this.state.messages.length) this.state.title = text.trim().slice(0, 40);
    this.streaming = false;
    this.state.messages.push({ role: 'user', text });
    this.state.phase = 'running';
    this.turn = new AbortController();
    this.publish();
    const sessionId = this.session;
    try {
      for (const option of this.state.options) {
        const value = config[option.id];
        if (!value || value === option.currentValue || !option.options.some((o) => o.value === value))
          continue;
        const reply = await this.request('session/set_config_option', {
          sessionId,
          configId: option.id,
          value,
        });
        this.options(reply.configOptions);
      }
      if (!this.turn.signal.aborted) {
        const reply = await this.request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: `User request:\n${text}` }],
        });
        if (reply.stopReason !== 'end_turn')
          this.state.messages.push({ role: 'error', text: `${t.stopped}: ${reply.stopReason}` });
      }
      if (!this.child?.killed) this.state.phase = 'ready';
    } catch (err) {
      this.close(errorText(err));
    } finally {
      this.clearTurn();
      this.publish();
    }
  }
  private clearTurn() {
    this.turn?.abort();
    this.turn = undefined;
    this.permits = [];
    this.approval?.(false);
    this.state.review = null;
  }
  cancel() {
    if (!this.turn || this.turn.signal.aborted) return;
    this.state.phase = 'stopping';
    this.turn.abort();
    this.approval?.(false);
    this.write({ method: 'session/cancel', params: { sessionId: this.session } });
    this.publish();
  }
  close(reason?: string) {
    if (this.state.phase === 'closed') return;
    this.state.phase = 'closed';
    this.connected.resolve();
    this.clearTurn();
    if (reason) this.state.messages.push({ role: 'error', text: reason });
    for (const pending of this.rpc.values()) pending.reject(Error('ACP closed'));
    this.child?.kill();
    this.publish();
  }
  decide(id: string, approve: boolean) {
    if (this.state.review?.id === id) this.approval?.(approve);
  }
  private async review(change: Change) {
    if (!this.reviewRequired) return true;
    const decision = Promise.withResolvers<boolean>();
    this.approval = decision.resolve;
    this.state.phase = 'review';
    this.state.review = change;
    this.publish();
    try {
      return await waitLimit(decision.promise, 300000, 'Review expired.');
    } finally {
      this.approval = undefined;
      this.state.review = null;
      if (this.state.phase === 'review') this.state.phase = 'running';
    }
  }

  permit(call: Call) {
    if (!this.turn || this.turn.signal.aborted || !allowed.has(call.name)) return false;
    const name = call.name.slice(prefix.length);
    const value = payload(name, call.args);
    this.permits = this.permits.filter((p) => p.expires > Date.now());
    this.permits.push({ name, value, expires: Date.now() + 15000 });
    return true;
  }
  private async execute(call: Call) {
    const { name } = call;
    const value = payload(name, call.arguments);
    const idx = this.permits.findIndex((p) => p.name === name && p.value === value && p.expires > Date.now());
    if (idx < 0 || !this.turn || this.turn.signal.aborted) throw Error('No active PreToolUse permit.');
    this.permits.splice(idx, 1);
    if (this.busy) throw Error('Tools are serial. Wait for the previous result.');
    this.busy = true;
    this.streaming = false;
    const message: Message = { role: 'tool', tool: name, text: value };
    this.state.messages.push(message);
    this.publish();
    try {
      const { signal } = this.turn;
      if (name === 'powershell') message.output = await this.workspace!.powershell(value, signal);
      else {
        const change = await this.workspace!.edit(value, signal, (c) => this.review(c));
        this.state.changes.push(change);
        message.output = `Saved ${change.path}. Re-read before editing again.`;
      }
      return message.output;
    } catch (err) {
      message.failed = true;
      message.output = errorText(err);
      throw err;
    } finally {
      this.busy = false;
      this.publish();
    }
  }
  async mcp(req: Request, gate: boolean) {
    if (req.method !== 'POST' || this.state.phase === 'closed') return new Response(null, { status: 405 });
    if (gate) return new Response(null, { status: this.permit((await req.json()) as Call) ? 204 : 403 });
    const { method, id, params } = (await req.json()) as {
      method: string;
      id?: string | number;
      params: Call & { protocolVersion: string };
    };
    if (id == null) return new Response(null, { status: 202 });
    const reply = (result: object) => Response.json({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: params.protocolVersion,
          serverInfo: { name: 'sbcode', version: '1.0.0' },
          capabilities: { tools: {} },
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        this.connected.resolve();
        return reply({ tools });
      case 'tools/call':
        try {
          return reply({ content: [{ type: 'text', text: await this.execute(params) }] });
        } catch (err) {
          return reply({ isError: true, content: [{ type: 'text', text: errorText(err) }] });
        }
      default:
        return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method unavailable' } });
    }
  }
}
