import { emitKeypressEvents, type Key } from 'node:readline';

const { stdin, stdout } = process;
const esc = '\x1b[';
const reset = `${esc}0m`;
export const width = Bun.stringWidth;
export const paint = (color: number, text: string, bold = false) =>
  `${esc}${bold ? '1;' : ''}38;5;${color}m${text}${reset}`;
export const fit = (text: string, cols: number) =>
  width(text) <= cols ? text : Bun.sliceAnsi(text, 0, cols, '…');
export const pad = (text: string, cols: number) => {
  const cut = fit(text, cols);
  return cut + ' '.repeat(Math.max(0, cols - width(cut)));
};

// Never interpret control sequences from the model, project files or paths as terminal commands.
export function visible(text: string) {
  return text
    .replaceAll('\r\n', '\n')
    .replaceAll('\t', '    ')
    .replace(
      /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
}
export function wrap(text: string, cols: number) {
  return Bun.wrapAnsi(visible(text), cols, { hard: true, wordWrap: false, trim: false }).split('\n');
}

export function markdown(text: string, cols: number) {
  const rendered = Bun.markdown.ansi(visible(text), {
    columns: cols,
    colors: true,
    hyperlinks: false,
    kittyGraphics: false,
  });
  // Entity decoding can introduce control characters. Keep only ANSI styling from the renderer.
  const safe = rendered.replace(
    /\x1b\[[\d;:]*m|[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu,
    (token) => (token.length === 1 ? visible(token) : token),
  );
  return Bun.wrapAnsi(safe.replace(/\n+$/, ''), cols, { hard: true, wordWrap: false, trim: false }).split(
    '\n',
  );
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export class Draft {
  text = '';
  private at = 0;

  private replace(from: number, end: number, value: string) {
    if (this.text.length + value.length - (end - from) > 64000) return false;
    this.text = this.text.slice(0, from) + value + this.text.slice(end);
    this.at = from + value.length;
    return true;
  }
  insert(text: string) {
    return this.replace(this.at, this.at, visible(text.replace(/\r\n?/g, '\n')));
  }
  take() {
    const text = this.text;
    this.text = '';
    this.at = 0;
    return text;
  }
  edit(key: string) {
    const { text, at } = this;
    const start = () => text.lastIndexOf('\n', at - 1) + 1;
    const end = () => {
      const i = text.indexOf('\n', at);
      return i < 0 ? text.length : i;
    };
    const previous = () => (at === 0 ? 0 : graphemes.segment(text).containing(at - 1)!.index);
    const next = () => at + (graphemes.segment(text).containing(at)?.segment.length ?? 0);
    switch (key) {
      case 'left':
        this.at = previous();
        break;
      case 'right':
        this.at = next();
        break;
      case 'home':
      case 'ctrl+a':
        this.at = at === 0 ? 0 : start();
        break;
      case 'end':
      case 'ctrl+e':
        this.at = end();
        break;
      case 'up': {
        const line = at === 0 ? 0 : start();
        if (line > 0)
          this.moveToColumn(text.lastIndexOf('\n', line - 2) + 1, line - 1, width(text.slice(line, at)));
        break;
      }
      case 'down': {
        const line = end() + 1;
        if (line <= text.length) {
          const last = text.indexOf('\n', line);
          this.moveToColumn(
            line,
            last < 0 ? text.length : last,
            width(text.slice(at === 0 ? 0 : start(), at)),
          );
        }
        break;
      }
      case 'backspace':
        this.replace(previous(), at, '');
        break;
      case 'delete':
        this.replace(at, next(), '');
        break;
      case 'ctrl+u':
        this.replace(0, at, '');
        break;
      case 'ctrl+k':
        this.replace(at, end(), '');
        break;
      case 'ctrl+w':
        this.replace(text.slice(0, at).replace(/\S+\s*$/u, '').length, at, '');
        break;
      case 'newline':
        return this.insert('\n');
    }
    return true;
  }
  private moveToColumn(from: number, end: number, cols: number) {
    this.at = from + Bun.sliceAnsi(this.text.slice(from, end), 0, cols).length;
  }
  viewport(cols: number, maxRows: number) {
    const lines: string[] = [];
    let offset = 0,
      row = 0,
      col = 0;
    for (const line of this.text.split('\n')) {
      const parts = width(line) < cols ? [line] : wrap(line, cols);
      if (width(parts.at(-1)!) === cols) parts.push('');
      for (const part of parts) {
        if (this.at >= offset) {
          row = lines.length;
          col = width(part.slice(0, this.at - offset));
        }
        lines.push(part);
        offset += part.length;
      }
      offset++;
    }
    const first = Math.max(0, row - maxRows + 1);
    return { lines: lines.slice(first, first + maxRows), row: row - first, col };
  }
}

export class Terminal {
  private previous: string[] = [];
  private active = false;
  private paste: string[] | null = null;
  private pasteSize = 0;
  constructor(
    private key: (name: string, text?: string) => void,
    private redraw: () => void,
  ) {}

  start() {
    this.active = true;
    process.once('exit', this.restore);
    stdin.setRawMode(true);
    stdout.write(`${esc}?1049h${esc}?2004h${esc}?25l${esc}2J`);
    emitKeypressEvents(stdin);
    stdin.on('keypress', this.press);
    stdin.resume();
    stdout.on('resize', this.resize);
  }
  private resize = () => {
    this.previous = [];
    this.redraw();
  };
  private press = (text: string | undefined, key: Key) => {
    const seq = key.sequence ?? text ?? '';
    if (this.paste) {
      if (seq === `${esc}201~`) {
        const value = this.paste.join('');
        this.paste = null;
        this.key('paste', value);
      } else if (this.pasteSize <= 64000) {
        this.paste.push(seq);
        this.pasteSize += seq.length;
      }
      return;
    }
    if (seq === `${esc}200~`) {
      this.paste = [];
      this.pasteSize = 0;
      return;
    }
    if (seq === '\n' || seq === '\x1b\r' || seq === '\x1b[13;2u') this.key('newline');
    else if (key.ctrl) this.key(`ctrl+${key.name}`);
    else if (key.name === 'return') this.key('enter');
    else if (text && !key.meta && !/[\x00-\x1f\x7f]/.test(text)) this.key('text', text);
    else if (key.name) this.key(key.name);
  };
  draw(rows: string[], cursor?: { row: number; col: number }) {
    if (!this.active) return;
    let output = `${esc}?25l`;
    for (let i = 0; i < rows.length; i++) {
      const line = fit(rows[i], stdout.columns);
      if (line !== this.previous[i]) output += `${esc}${i + 1};1H${reset}${esc}2K${line}`;
      this.previous[i] = line;
    }
    if (cursor) output += `${esc}${cursor.row + 1};${cursor.col + 1}H${esc}?25h`;
    stdout.write(output);
  }
  restore = () => {
    if (!this.active) return;
    this.active = false;
    stdout.off('resize', this.resize);
    stdin.off('keypress', this.press);
    stdin.setRawMode(false);
    stdin.pause();
    stdout.write(`${reset}${esc}?2004l${esc}?25h${esc}?1049l`);
  };
}
