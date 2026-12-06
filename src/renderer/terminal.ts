/**
 * 极简终端模拟器 (纯 TypeScript，无 DOM 依赖，便于测试)：
 * 光标移动 / 清屏 / 滚动区域 / SGR 颜色 / 备用屏幕。足够 shell、top、less 等日常使用；
 * 不追求完整兼容 xterm (鼠标、字符集切换等被忽略)。
 */

export interface TermStyle {
  /** 'p0'..'p15' 走主题 CSS 变量，其余为 #rrggbb */
  fg: string | null;
  bg: string | null;
  bold: boolean;
  dim: boolean;
  underline: boolean;
  inverse: boolean;
}

interface Cell {
  ch: string;
  st: TermStyle;
}

const DEFAULT_STYLE: TermStyle = { fg: null, bg: null, bold: false, dim: false, underline: false, inverse: false };
const SCROLLBACK_LIMIT = 1000;

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function palette256(n: number): string {
  if (n < 16) return `p${n}`;
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `#${[v, v, v].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
  }
  const i = n - 16;
  const lv = (x: number): number => (x === 0 ? 0 : 55 + x * 40);
  return `#${[lv(Math.floor(i / 36)), lv(Math.floor(i / 6) % 6), lv(i % 6)].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export class TerminalEmulator {
  readonly cols: number;
  readonly rows: number;
  private screen: Cell[][];
  private mainScreen: Cell[][] | null = null;
  private scrollback: string[] = [];
  private cx = 0;
  private cy = 0;
  private wrapPending = false;
  private style: TermStyle = DEFAULT_STYLE;
  private saved: { x: number; y: number; style: TermStyle } = { x: 0, y: 0, style: DEFAULT_STYLE };
  private top = 0;
  private bottom: number;
  private cursorVisible = true;
  private mode: 'text' | 'esc' | 'csi' | 'osc' | 'skip1' = 'text';
  private csi = '';
  private osc = '';
  private decoderCarry = '';

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.bottom = rows - 1;
    this.screen = this.blankScreen();
  }

  private blankRow(): Cell[] {
    return Array.from({ length: this.cols }, () => ({ ch: ' ', st: DEFAULT_STYLE }));
  }

  private blankScreen(): Cell[][] {
    return Array.from({ length: this.rows }, () => this.blankRow());
  }

  /** 屏幕内容 (纯文本，去掉行尾空格)，测试用 */
  text(): string[] {
    return this.screen.map((r) => r.map((c) => c.ch).join('').replace(/\s+$/, ''));
  }

  cursor(): { x: number; y: number } {
    return { x: this.cx, y: this.cy };
  }

  write(input: string): void {
    const s = this.decoderCarry + input;
    this.decoderCarry = '';
    for (const ch of s) this.feed(ch);
  }

  private feed(ch: string): void {
    const code = ch.codePointAt(0)!;
    switch (this.mode) {
      case 'text':
        if (code === 0x1b) this.mode = 'esc';
        else this.text1(ch, code);
        return;
      case 'esc':
        this.escape(ch);
        return;
      case 'csi':
        if (code >= 0x40 && code <= 0x7e) {
          this.mode = 'text';
          this.runCsi(this.csi, ch);
          this.csi = '';
        } else if (code === 0x1b) {
          this.mode = 'esc';
          this.csi = '';
        } else {
          this.csi += ch;
        }
        return;
      case 'osc':
        if (code === 0x07) this.mode = 'text';
        else if (code === 0x1b) this.mode = 'skip1'; // ESC \ 结束
        else this.osc += ch;
        return;
      case 'skip1':
        this.mode = 'text';
        return;
    }
  }

  private escape(ch: string): void {
    this.mode = 'text';
    switch (ch) {
      case '[':
        this.mode = 'csi';
        this.csi = '';
        return;
      case ']':
        this.mode = 'osc';
        this.osc = '';
        return;
      case '(':
      case ')':
      case '*':
      case '+':
      case '#':
        this.mode = 'skip1';
        return;
      case '7':
        this.saved = { x: this.cx, y: this.cy, style: this.style };
        return;
      case '8':
        this.cx = this.saved.x;
        this.cy = this.saved.y;
        this.style = this.saved.style;
        this.wrapPending = false;
        return;
      case 'M':
        this.reverseIndex();
        return;
      case 'D':
        this.index();
        return;
      case 'E':
        this.cx = 0;
        this.index();
        return;
      case 'c':
        this.reset();
        return;
      default:
        return; // = > 等忽略
    }
  }

  private reset(): void {
    this.screen = this.blankScreen();
    this.mainScreen = null;
    this.cx = this.cy = 0;
    this.top = 0;
    this.bottom = this.rows - 1;
    this.style = DEFAULT_STYLE;
    this.wrapPending = false;
  }

  private text1(ch: string, code: number): void {
    if (code < 0x20 || code === 0x7f) {
      switch (code) {
        case 0x0a:
        case 0x0b:
        case 0x0c:
          this.index();
          break;
        case 0x0d:
          this.cx = 0;
          this.wrapPending = false;
          break;
        case 0x08:
          if (this.cx > 0) this.cx--;
          this.wrapPending = false;
          break;
        case 0x09:
          this.cx = Math.min(this.cols - 1, (Math.floor(this.cx / 8) + 1) * 8);
          this.wrapPending = false;
          break;
        default:
          break;
      }
      return;
    }
    const wide = isWide(code);
    const w = wide ? 2 : 1;
    if (this.wrapPending || this.cx + w > this.cols) {
      this.cx = 0;
      this.index();
      this.wrapPending = false;
    }
    this.screen[this.cy][this.cx] = { ch, st: this.style };
    if (wide && this.cx + 1 < this.cols) this.screen[this.cy][this.cx + 1] = { ch: '', st: this.style };
    this.cx += w;
    if (this.cx >= this.cols) {
      this.cx = this.cols - 1;
      this.wrapPending = true;
    }
  }

  private index(): void {
    if (this.cy === this.bottom) this.scrollUp(1);
    else if (this.cy < this.rows - 1) this.cy++;
  }

  private reverseIndex(): void {
    if (this.cy === this.top) this.scrollDown(1);
    else if (this.cy > 0) this.cy--;
  }

  private scrollUp(n: number): void {
    for (let i = 0; i < n; i++) {
      const [gone] = this.screen.splice(this.top, 1);
      // 只有主屏幕且滚动区域是整屏时才进入回滚历史
      if (!this.mainScreen && this.top === 0 && this.bottom === this.rows - 1) {
        this.scrollback.push(this.rowHtml(gone, -1));
        if (this.scrollback.length > SCROLLBACK_LIMIT) this.scrollback.shift();
      }
      this.screen.splice(this.bottom, 0, this.blankRow());
    }
  }

  private scrollDown(n: number): void {
    for (let i = 0; i < n; i++) {
      this.screen.splice(this.bottom, 1);
      this.screen.splice(this.top, 0, this.blankRow());
    }
  }

  private runCsi(params: string, final: string): void {
    const priv = params.startsWith('?');
    const nums = (priv ? params.slice(1) : params).split(';').map((x) => (x === '' ? NaN : Number(x)));
    const n = (i: number, d: number): number => (Number.isFinite(nums[i]) && nums[i] > 0 ? nums[i] : d);
    const clampX = (x: number): number => Math.max(0, Math.min(this.cols - 1, x));
    const clampY = (y: number): number => Math.max(0, Math.min(this.rows - 1, y));
    this.wrapPending = false;
    if (priv) {
      if (final === 'h' || final === 'l') {
        const on = final === 'h';
        for (const m of nums) {
          if (m === 25) this.cursorVisible = on;
          else if (m === 1049 || m === 1047 || m === 47) this.altScreen(on);
        }
      }
      return;
    }
    switch (final) {
      case 'A': this.cy = clampY(this.cy - n(0, 1)); break;
      case 'B': this.cy = clampY(this.cy + n(0, 1)); break;
      case 'C': this.cx = clampX(this.cx + n(0, 1)); break;
      case 'D': this.cx = clampX(this.cx - n(0, 1)); break;
      case 'E': this.cy = clampY(this.cy + n(0, 1)); this.cx = 0; break;
      case 'F': this.cy = clampY(this.cy - n(0, 1)); this.cx = 0; break;
      case 'G': this.cx = clampX(n(0, 1) - 1); break;
      case 'd': this.cy = clampY(n(0, 1) - 1); break;
      case 'H':
      case 'f':
        this.cy = clampY(n(0, 1) - 1);
        this.cx = clampX(n(1, 1) - 1);
        break;
      case 'J': this.eraseDisplay(Number.isFinite(nums[0]) ? nums[0] : 0); break;
      case 'K': this.eraseLine(Number.isFinite(nums[0]) ? nums[0] : 0); break;
      case 'L': this.insertLines(n(0, 1)); break;
      case 'M': this.deleteLines(n(0, 1)); break;
      case 'P': this.deleteChars(n(0, 1)); break;
      case '@': this.insertChars(n(0, 1)); break;
      case 'X': this.eraseChars(n(0, 1)); break;
      case 'S': this.scrollUp(n(0, 1)); break;
      case 'T': this.scrollDown(n(0, 1)); break;
      case 's': this.saved = { x: this.cx, y: this.cy, style: this.style }; break;
      case 'u': this.cx = this.saved.x; this.cy = this.saved.y; break;
      case 'r': {
        const t = clampY(n(0, 1) - 1);
        const b = clampY(n(1, this.rows) - 1);
        if (t < b) {
          this.top = t;
          this.bottom = b;
        }
        this.cx = 0;
        this.cy = this.top;
        break;
      }
      case 'm': this.sgr(nums); break;
      default: break; // c / n / t 等忽略
    }
  }

  private altScreen(on: boolean): void {
    if (on && !this.mainScreen) {
      this.mainScreen = this.screen;
      this.screen = this.blankScreen();
      this.cx = this.cy = 0;
    } else if (!on && this.mainScreen) {
      this.screen = this.mainScreen;
      this.mainScreen = null;
    }
    this.top = 0;
    this.bottom = this.rows - 1;
  }

  private eraseDisplay(mode: number): void {
    if (mode === 2 || mode === 3) this.screen = this.blankScreen();
    else if (mode === 0) {
      this.eraseLine(0);
      for (let y = this.cy + 1; y < this.rows; y++) this.screen[y] = this.blankRow();
    } else if (mode === 1) {
      this.eraseLine(1);
      for (let y = 0; y < this.cy; y++) this.screen[y] = this.blankRow();
    }
  }

  private eraseLine(mode: number): void {
    const row = this.screen[this.cy];
    const from = mode === 0 ? this.cx : 0;
    const to = mode === 1 ? this.cx : this.cols - 1;
    for (let x = from; x <= to; x++) row[x] = { ch: ' ', st: DEFAULT_STYLE };
  }

  private eraseChars(n: number): void {
    for (let x = this.cx; x < Math.min(this.cols, this.cx + n); x++) this.screen[this.cy][x] = { ch: ' ', st: DEFAULT_STYLE };
  }

  private insertChars(n: number): void {
    const row = this.screen[this.cy];
    for (let i = 0; i < n; i++) {
      row.splice(this.cx, 0, { ch: ' ', st: DEFAULT_STYLE });
      row.pop();
    }
  }

  private deleteChars(n: number): void {
    const row = this.screen[this.cy];
    for (let i = 0; i < n; i++) {
      row.splice(this.cx, 1);
      row.push({ ch: ' ', st: DEFAULT_STYLE });
    }
  }

  private insertLines(n: number): void {
    if (this.cy < this.top || this.cy > this.bottom) return;
    for (let i = 0; i < n; i++) {
      this.screen.splice(this.bottom, 1);
      this.screen.splice(this.cy, 0, this.blankRow());
    }
  }

  private deleteLines(n: number): void {
    if (this.cy < this.top || this.cy > this.bottom) return;
    for (let i = 0; i < n; i++) {
      this.screen.splice(this.cy, 1);
      this.screen.splice(this.bottom, 0, this.blankRow());
    }
  }

  private sgr(nums: number[]): void {
    const list = nums.length ? nums : [0];
    let st = { ...this.style };
    for (let i = 0; i < list.length; i++) {
      const p = Number.isFinite(list[i]) ? list[i] : 0;
      if (p === 0) st = { ...DEFAULT_STYLE };
      else if (p === 1) st.bold = true;
      else if (p === 2) st.dim = true;
      else if (p === 4) st.underline = true;
      else if (p === 7) st.inverse = true;
      else if (p === 22) { st.bold = false; st.dim = false; }
      else if (p === 24) st.underline = false;
      else if (p === 27) st.inverse = false;
      else if (p >= 30 && p <= 37) st.fg = `p${p - 30}`;
      else if (p >= 90 && p <= 97) st.fg = `p${p - 90 + 8}`;
      else if (p >= 40 && p <= 47) st.bg = `p${p - 40}`;
      else if (p >= 100 && p <= 107) st.bg = `p${p - 100 + 8}`;
      else if (p === 39) st.fg = null;
      else if (p === 49) st.bg = null;
      else if (p === 38 || p === 48) {
        const target = p === 38 ? 'fg' : 'bg';
        if (list[i + 1] === 5 && Number.isFinite(list[i + 2])) {
          st[target] = palette256(Math.max(0, Math.min(255, list[i + 2])));
          i += 2;
        } else if (list[i + 1] === 2 && [2, 3, 4].every((k) => Number.isFinite(list[i + k]))) {
          const [r, g, b] = [list[i + 2], list[i + 3], list[i + 4]].map((x) => Math.max(0, Math.min(255, x)));
          st[target] = `#${[r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
          i += 4;
        }
      }
    }
    this.style = st;
  }

  private styleAttrs(st: TermStyle): string {
    let fg = st.fg;
    let bg = st.bg;
    if (st.inverse) [fg, bg] = [bg ?? 'default-bg', fg ?? 'default-fg'];
    const cls: string[] = [];
    const inline: string[] = [];
    if (fg) {
      if (/^p\d+$|^default-/.test(fg)) cls.push(`t-fg-${fg}`);
      else inline.push(`color:${fg}`);
    }
    if (bg) {
      if (/^p\d+$|^default-/.test(bg)) cls.push(`t-bg-${bg}`);
      else inline.push(`background:${bg}`);
    }
    if (st.bold) cls.push('t-bold');
    if (st.dim) cls.push('t-dim');
    if (st.underline) cls.push('t-ul');
    return `${cls.length ? ` class="${cls.join(' ')}"` : ''}${inline.length ? ` style="${inline.join(';')}"` : ''}`;
  }

  private rowHtml(row: Cell[], cursorX: number): string {
    let out = '';
    let run = '';
    let runStyle: TermStyle | null = null;
    const flush = (): void => {
      if (!run) return;
      const attrs = runStyle ? this.styleAttrs(runStyle) : '';
      out += attrs ? `<span${attrs}>${run}</span>` : run;
      run = '';
    };
    const end = (() => {
      let e = row.length;
      while (e > 0 && row[e - 1].ch === ' ' && row[e - 1].st === DEFAULT_STYLE) e--;
      return Math.max(e, cursorX + 1);
    })();
    for (let x = 0; x < end; x++) {
      const c = row[x];
      if (c.ch === '') continue; // 宽字符占位
      const isCursor = x === cursorX;
      if (isCursor) {
        flush();
        out += `<span class="t-cursor">${esc(c.ch === '' ? ' ' : c.ch)}</span>`;
        runStyle = null;
        continue;
      }
      if (runStyle !== c.st && !(runStyle && JSON.stringify(runStyle) === JSON.stringify(c.st))) {
        flush();
        runStyle = c.st;
      }
      const wide = row[x + 1]?.ch === '' && c.ch !== ' ';
      run += wide ? `<span class="t-wide">${esc(c.ch)}</span>` : esc(c.ch);
    }
    flush();
    return out;
  }

  /** 渲染为 HTML：回滚历史 + 当前屏幕，每行一个 <div> */
  renderHtml(): string {
    const lines = this.scrollback.map((l) => `<div>${l || ' '}</div>`);
    for (let y = 0; y < this.rows; y++) {
      const html = this.rowHtml(this.screen[y], this.cursorVisible && y === this.cy ? this.cx : -1);
      lines.push(`<div>${html || ' '}</div>`);
    }
    return lines.join('');
  }
}

/** 键盘事件 → 发给远端的字节序列；不处理的键返回 null */
export function keyToSequence(ev: { key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean }): string | null {
  if (ev.metaKey) return null;
  const k = ev.key;
  const map: Record<string, string> = {
    Enter: '\r',
    Backspace: '\x7f',
    Tab: ev.shiftKey ? '\x1b[Z' : '\t',
    Escape: '\x1b',
    ArrowUp: '\x1b[A',
    ArrowDown: '\x1b[B',
    ArrowRight: '\x1b[C',
    ArrowLeft: '\x1b[D',
    Home: '\x1b[H',
    End: '\x1b[F',
    Delete: '\x1b[3~',
    PageUp: '\x1b[5~',
    PageDown: '\x1b[6~',
    Insert: '\x1b[2~',
  };
  if (map[k] !== undefined) return map[k];
  if (ev.ctrlKey && k.length === 1) {
    const c = k.toLowerCase().charCodeAt(0);
    if (c >= 0x61 && c <= 0x7a) return String.fromCharCode(c - 0x60);
    if (k === '[') return '\x1b';
    if (k === ']') return '\x1d';
    if (k === '\\') return '\x1c';
    if (k === ' ') return '\x00';
    return null;
  }
  if (k.length >= 1 && [...k].length === 1) return ev.altKey ? `\x1b${k}` : k;
  return null;
}
