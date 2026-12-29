#!/usr/bin/env bun
import { parseArgs } from 'node:util';
import { t, language } from './i18n';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Thread } from './agent';
import { distribution, pwsh } from './runtime';
import { Draft, Terminal, fit, markdown, pad, paint, visible, width, wrap } from './terminal';
import type { Change } from './tools';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    lang: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
    review: { type: 'boolean' },
    yolo: { type: 'boolean' },
  },
});
const preferred = values.lang ?? process.env.SBCODE_LANG;
if (preferred !== undefined) language(preferred);
if (values.help) {
  console.log(t.usage);
  process.exit(0);
}
if (positionals.length > 1 || (values.review && values.yolo)) throw Error(t.usage);
const reviewRequired = values.review === true;
distribution();
if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error(t.tty);
if (!fs.existsSync(pwsh)) throw Error(t.missing);
const playground = path.join(import.meta.dir, 'playground');
if (!positionals.length) fs.mkdirSync(playground, { recursive: true });
const root = fs.realpathSync(positionals[0] ?? playground);
const app = fs.realpathSync(import.meta.dir);
function outside(dir: string, file: string) {
  const relative = path.relative(dir, file);
  return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
}
if (
  !fs.statSync(root).isDirectory() ||
  !outside(root, app) ||
  (!outside(app, root) && outside(playground, root))
) {
  throw Error(t.project);
}

const accent = 209,
  muted = 245,
  bright = 255,
  line = 239,
  green = 79,
  red = 210,
  sky = 110;
type Dialog = keyof typeof t.panels;
type Message = Thread['state']['messages'][number];
const cache = new WeakMap<
  Message,
  { locale: typeof t; cols: number; detail: boolean; text: string; output?: string; rows: string[] }
>();

class Session {
  thread = new Thread(refresh, reviewRequired);
  draft = new Draft();
  config: Record<string, string> = {};
  scroll = 0;
  detail = false;
  reviewPage = 0;
  reviewedId = '';
}
const sessions: Session[] = [];
let active: Session;
let dialog: Dialog | null = null;
let index = 0,
  page = 0,
  pageSize = 1,
  maxScroll = 0;
let notice = '',
  shownApproval = '';
let timer: Timer | undefined;
let stopped = false;
const tty = new Terminal(onKey, refresh);

// Only agy MCP and its single-use gate use loopback. There is no browser or UI control endpoint.
const bridge = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  maxRequestBodySize: 512 * 1024,
  async fetch(req, server) {
    if (req.headers.get('host') !== `127.0.0.1:${server.port}` || req.headers.has('origin'))
      return new Response(null, { status: 403 });
    const match = /^\/mcp\/([0-9a-f-]+)(\/gate)?$/.exec(new URL(req.url).pathname);
    const target = match && sessions.find((s) => s.thread.secret === match[1]);
    if (!target) return new Response(null, { status: 404 });
    server.timeout(req, 0);
    try {
      return await target.thread.mcp(req, Boolean(match[2]));
    } catch {
      return new Response(null, { status: 400 });
    }
  },
});

function create() {
  if (sessions.length >= 8) {
    notice = t.full;
    return;
  }
  active = new Session();
  sessions.push(active);
  void active.thread.open(root, bridge.url.origin);
}
function quit() {
  if (stopped) return;
  stopped = true;
  clearTimeout(timer);
  tty.restore();
  for (const s of sessions) s.thread.close();
  void bridge.stop(true);
}
function refresh() {
  if (stopped || timer) return;
  timer = setTimeout(() => {
    timer = undefined;
    render();
  }, 16);
}
function choices(mode: Dialog) {
  if (mode === 'sessions')
    return sessions.map((s, i) => ({
      value: String(i),
      name: `${i + 1}  ${t.status[s.thread.state.phase]}   ${s.thread.state.title || t.newSession}`,
    }));
  const opts = active.thread.state.options.find((o) => o.id === mode)?.options ?? [];
  return mode === 'thought_level' ? opts.map((o) => ({ ...o, name: t.effort[o.value] ?? o.name })) : opts;
}
function open(mode: Dialog) {
  if (dialog === mode) {
    dialog = null;
    return;
  }
  const option = active.thread.state.options.find((o) => o.id === mode);
  if (mode === 'model' || mode === 'thought_level') {
    if (active.thread.state.phase !== 'ready') {
      notice = t.notReady;
      return;
    }
    if (!option?.options.length) {
      notice = t.unavailable;
      return;
    }
  }
  dialog = mode;
  page = 0;
  index =
    mode === 'sessions'
      ? sessions.indexOf(active)
      : Math.max(
          0,
          choices(mode).findIndex((o) => o.value === (active.config[mode] ?? option?.currentValue)),
        );
}
function confirmChoice() {
  if (!dialog) return;
  const opt = choices(dialog)[index];
  if (dialog === 'sessions') active = sessions[index];
  else if ((dialog === 'model' || dialog === 'thought_level') && opt) {
    active.config[dialog] = opt.value;
    if (dialog === 'model') delete active.config.thought_level;
  }
  dialog = null;
}
function onKey(key: string, text = '') {
  if (stopped) return;
  const { thread, draft } = active;
  const { phase, review } = thread.state;
  const busy = phase === 'running' || phase === 'review' || phase === 'stopping';
  notice = '';
  refresh();
  if (key === 'ctrl+l') {
    language();
    page = 0;
    return;
  }
  if (key === 'ctrl+q') return quit();
  if (key === 'ctrl+c') {
    if (dialog) dialog = null;
    else if (busy) thread.cancel();
    else if (draft.text) draft.take();
    else quit();
    return;
  }
  if (key === 'ctrl+n') {
    dialog = null;
    create();
    return;
  }
  if (key === 'ctrl+b') return open('sessions');
  if (key === 'ctrl+x') return open('close');
  if (key === 'ctrl+g') return open('help');
  if (key === 'ctrl+p') return open('model');
  if (key === 'ctrl+t') return open('thought_level');
  if (key === 'ctrl+d') return open('changes');
  if (key === 'ctrl+o') {
    active.detail = !active.detail;
    return;
  }
  if (dialog === 'close') {
    if (key === 'text' && text === 'y') {
      const pos = sessions.indexOf(active);
      sessions.splice(pos, 1);
      thread.close();
      if (sessions.length) active = sessions[Math.min(pos, sessions.length - 1)];
      else create();
    }
    dialog = null;
    return;
  }
  if (dialog && key === 'escape') {
    dialog = null;
    return;
  }
  if (dialog && dialog !== 'help' && dialog !== 'changes') {
    const opts = choices(dialog);
    if (key === 'up') index = Math.max(0, index - 1);
    if (key === 'down') index = Math.min(opts.length - 1, index + 1);
    if (key === 'enter') confirmChoice();
    return;
  }
  if (dialog || review) {
    let position = dialog ? page : active.reviewPage;
    if (key === 'up') position--;
    if (key === 'down') position++;
    if (key === 'pageup') position -= pageSize;
    if (key === 'pagedown' || (key === 'text' && text === ' ')) position += pageSize;
    if (key === 'home') position = 0;
    if (key === 'end') position = maxScroll;
    position = Math.max(0, Math.min(maxScroll, position));
    if (dialog) page = position;
    else if (review) {
      active.reviewPage = position;
      if (key === 'escape') thread.cancel();
      if ((key === 'ctrl+y' || key === 'ctrl+r') && shownApproval === review.id) {
        shownApproval = '';
        thread.decide(review.id, key === 'ctrl+y');
      }
    }
    return;
  }
  if (key === 'escape') {
    if (busy) thread.cancel();
    else active.scroll = 0;
    return;
  }
  if (key === 'pageup') {
    active.scroll = Math.min(maxScroll, active.scroll + pageSize);
    return;
  }
  if (key === 'pagedown') {
    active.scroll = Math.max(0, active.scroll - pageSize);
    return;
  }
  if (key === 'end' && active.scroll) {
    active.scroll = 0;
    return;
  }
  if (key === 'enter') {
    if (phase === 'ready' && draft.text.trim()) {
      active.scroll = 0;
      void thread.prompt(draft.take(), active.config);
    } else if (phase !== 'ready') notice = t.retained;
    return;
  }
  if (phase === 'closed') return;
  if (!(key === 'paste' || key === 'text' ? draft.insert(text) : draft.edit(key))) notice = t.tooLong;
}

function messageRows(m: Message, cols: number, detail: boolean) {
  const prior = cache.get(m);
  if (
    prior &&
    prior.locale === t &&
    prior.cols === cols &&
    prior.detail === detail &&
    prior.text === m.text &&
    prior.output === m.output
  )
    return prior.rows;
  const rows: string[] = [];
  if (m.role === 'tool') {
    const title = m.tool === 'powershell' ? 'PowerShell' : 'Hashline edit';
    const color = m.failed ? red : m.output === undefined ? accent : green;
    const state = m.failed ? t.failed : m.output === undefined ? t.status.running : t.done;
    rows.push(
      `${paint(color, `● ${title}`)} ${paint(muted, state)}  ${paint(muted, fit(visible(m.text.split('\n', 1)[0]), cols - 25))}`,
    );
    if (detail || m.failed) {
      const body = detail ? `${m.text}\n${m.output ?? ''}` : (m.output ?? '');
      for (const row of wrap(body, cols - 3))
        rows.push(paint(line, ' │ ') + paint(m.failed ? red : 250, row));
    }
  } else {
    const color = { error: red, agent: accent, user: sky }[m.role];
    rows.push(paint(color, t.roles[m.role], true));
    if (m.role === 'agent') rows.push(...markdown(m.text, cols));
    else rows.push(...wrap(m.text, cols).map((r) => paint(m.role === 'error' ? red : 252, r)));
  }
  rows.push('');
  cache.set(m, { locale: t, cols, detail, text: m.text, output: m.output, rows });
  return rows;
}
function history(cols: number, height: number) {
  const messages = active.thread.state.messages;
  if (!messages.length) {
    maxScroll = 0;
    const rows = [
      paint(accent, '╱╱  sbcode', true),
      '',
      paint(bright, t.welcome, true),
      ...wrap(root, cols - 4).map((l) => paint(muted, l)),
      '',
      ...wrap(reviewRequired ? t.reviewPolicy : t.yoloPolicy, cols - 4).map((l) => paint(250, l)),
    ];
    return [
      ...Array(Math.max(0, Math.floor((height - rows.length) / 2))).fill(''),
      ...rows.map((r) => '  ' + r),
    ];
  }
  const blocks: string[][] = [];
  let count = 0;
  for (let i = messages.length - 1; i >= 0 && count <= active.scroll + height + pageSize; i--) {
    const block = messageRows(messages[i], cols, active.detail);
    blocks.push(block);
    count += block.length;
  }
  maxScroll = Math.max(0, count - height);
  active.scroll = Math.min(active.scroll, maxScroll);
  const end = count - active.scroll;
  return blocks
    .reverse()
    .flat()
    .slice(Math.max(0, end - height), end);
}
function diff(change: Change, cols: number, waiting: boolean) {
  const label = waiting ? (change.create ? t.add : t.edit) : t.saved;
  const rows = wrap(`${label}  ${change.path}`, cols).map((s) => paint(waiting ? accent : green, s, true));
  rows.push('');
  for (const line of change.diff.split('\n')) {
    const color = line.startsWith('+') ? green : line.startsWith('-') ? red : muted;
    for (const row of wrap(line, cols)) rows.push(paint(color, row));
  }
  rows.push('');
  return rows;
}
function panel(cols: number, height: number, review: Change | null) {
  let rows: string[];
  const state = active.thread.state;
  if (!dialog && review) {
    if (active.reviewedId !== review.id) {
      active.reviewedId = review.id;
      active.reviewPage = 0;
    }
    shownApproval = review.id;
    rows = diff(review, cols, true);
  } else if (dialog === 'changes') {
    rows = state.changes.length
      ? state.changes
          .slice()
          .reverse()
          .flatMap((c) => diff(c, cols, false))
      : [t.empty];
  } else if (dialog === 'help') rows = t.help.flatMap((l) => wrap(l, cols));
  else if (dialog === 'close') rows = [...wrap(t.confirmClose, cols), '', paint(red, t.closeHint)];
  else if (dialog) {
    rows = choices(dialog).map((o, i) =>
      paint(
        index === i ? accent : 252,
        `${index === i ? '›' : ' '} ${visible(o.name).replaceAll('\n', ' ')}`,
        index === i,
      ),
    );
    page = Math.max(0, index - height + 1);
  } else return [];
  maxScroll = Math.max(0, rows.length - height);
  const first = Math.min(maxScroll, dialog ? page : active.reviewPage);
  return rows.slice(first, first + height);
}
function sidebar(rows: number, cols: number) {
  const left = [paint(muted, t.panels.sessions + '  ' + sessions.length + '/8'), ''];
  for (const s of sessions) {
    const { title, phase } = s.thread.state;
    const color = phase === 'review' ? accent : phase === 'running' ? green : s === active ? bright : muted;
    left.push(
      paint(
        color,
        (s === active ? '› ' : '  ') +
          (phase === 'review' ? '[!] ' : phase === 'running' ? '● ' : '') +
          visible(title || t.newSession).replaceAll('\n', ' '),
        s === active,
      ),
    );
  }
  if (rows >= left.length + 6) {
    while (left.length < rows - 4) left.push('');
    left.push(
      paint(muted, t.workspace),
      fit(visible(path.basename(root)), cols),
      '',
      paint(accent, 'agy  /  ACP'),
    );
  }
  return left;
}
function render() {
  const { columns: w, rows: h } = process.stdout;
  shownApproval = '';
  if (w < 46 || h < 12) {
    tty.draw([paint(accent, t.small), ...Array(Math.max(0, h - 1)).fill('')]);
    return;
  }
  const state = active.thread.state;
  const side = w >= 104 ? Math.min(30, Math.floor(w * 0.23)) : 0;
  const cols = w - side - 4,
    height = h - 4;
  const reviewing = !dialog && !!state.review;
  const mode = dialog
    ? t.panels[dialog]
    : reviewing
      ? t.reviewTitle
      : visible(state.title || t.newSession).replaceAll('\n', ' ');
  const color = state.phase === 'ready' ? green : state.phase === 'closed' ? red : accent;
  const badge =
    paint(reviewRequired ? sky : accent, reviewRequired ? t.manual : 'YOLO', true) +
    paint(color, `  ● ${t.status[state.phase]}`);
  const brand = paint(accent, '╱╱ sbcode', true);
  const title = brand + paint(line, '  /  ') + paint(bright, mode, true);
  const rows = ['  ' + pad(title, w - width(badge) - 5) + ' ' + badge, paint(line, '─'.repeat(w))];
  const left = side ? sidebar(height, side - 4) : [];
  let content: string[], cursor: { row: number; col: number } | undefined;
  let hint = width(t.keys) <= w - 2 ? t.keys : t.compact;
  if (dialog || reviewing) {
    pageSize = height - 1;
    content = panel(cols, height, state.review);
    hint = reviewing
      ? t.reviewHint
      : dialog === 'close'
        ? t.closeHint
        : dialog === 'help' || dialog === 'changes'
          ? t.scrollHint
          : t.pickerHint;
    if (maxScroll) hint += `   ${1 + (dialog ? page : active.reviewPage)}/${maxScroll + 1}`;
  } else {
    const draft = active.draft.viewport(cols - 5, Math.min(6, Math.floor(h / 4)));
    const inputRows = Math.max(2, draft.lines.length);
    const msgHeight = height - inputRows - 3;
    pageSize = Math.max(1, msgHeight - 1);
    content = history(cols, msgHeight).slice(0, msgHeight);
    while (content.length < msgHeight) content.push('');
    const model = state.options
      .map((o) => {
        const value = active.config[o.id] ?? o.currentValue;
        if (o.id === 'thought_level' && t.effort[value]) return t.effort[value];
        return o.options.find((v) => v.value === value)?.name;
      })
      .filter(Boolean)
      .join('  ·  ');
    const prompt = state.phase === 'closed' ? t.newHint : state.phase === 'running' ? t.cancel : t.send;
    const inf = active.scroll ? `↑ ${active.scroll} ${t.bottom}` : model || 'agy ACP';
    content.push(paint(line, '╭' + '─'.repeat(cols - 2) + '╮'));
    for (let i = 0; i < inputRows; i++) {
      const value = !i && !active.draft.text ? paint(muted, t.placeholder) : (draft.lines[i] ?? '');
      content.push(
        paint(line, '│') + paint(accent, i === 0 ? ' › ' : '   ') + pad(value, cols - 5) + paint(line, '│'),
      );
    }
    content.push(paint(line, '╰' + '─'.repeat(cols - 2) + '╯'));
    content.push(' ' + pad(paint(muted, visible(inf)), cols - width(prompt) - 3) + paint(accent, prompt));
    if (state.phase !== 'closed')
      cursor = { row: 2 + msgHeight + 1 + draft.row, col: side + 2 + 4 + draft.col };
  }
  for (let i = 0; i < height; i++) {
    const rail = side ? '  ' + pad(left[i] ?? '', side - 4) + ' ' + paint(line, '│') : '';
    rows.push(rail + '  ' + fit(content[i] ?? '', cols));
  }
  rows.push(paint(line, '─'.repeat(w)), '  ' + paint(notice || reviewing ? accent : muted, notice || hint));
  tty.draw(rows, cursor);
}

process.once('SIGINT', quit);
process.once('SIGTERM', quit);
process.once('SIGHUP', quit);
process.stdin.once('end', quit);
tty.start();
create();
