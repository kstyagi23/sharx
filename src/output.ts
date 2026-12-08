import { safeDisplay } from './utils.js';

export class Output {
  constructor(readonly json = false, readonly quiet = false) {}
  private color(code: string, value: string): string {
    return !this.json && process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== '0'
      ? `\x1b[${code}m${value}\x1b[0m` : value;
  }
  data(value: unknown): void { console.log(JSON.stringify(value, null, 2)); }
  success(message: string, value: unknown = { ok: true }): void {
    if (this.json) this.data(value);
    else if (!this.quiet) console.log(this.color('32', message));
  }
  info(message: string): void { if (!this.json && !this.quiet) console.error(safeDisplay(message)); }
  table(headers: string[], rows: unknown[][]): void {
    const cells = rows.map(row => row.map(safeDisplay));
    const widths = headers.map((h, i) => Math.min(64, Math.max(h.length, ...cells.map(r => (r[i] ?? '').length))));
    const line = (row: string[], status = false) => row.map((v, i) => {
      const cell = v.slice(0, widths[i]).padEnd(widths[i]);
      return status && headers[i] === 'STATUS' ? this.color(v === 'OK' ? '32' : '31', cell) : cell;
    }).join('  ').trimEnd();
    console.log(this.color('1;36', line(headers)));
    console.log(this.color('2', line(widths.map(w => '─'.repeat(w)))));
    cells.forEach(row => console.log(line(row, true)));
  }
  async progress<T>(label: string, work: () => Promise<T>): Promise<T> {
    if (this.json || this.quiet || !process.stderr.isTTY) return work();
    const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    let i = 0;
    const draw = () => process.stderr.write(`\r${frames[i++ % frames.length]} ${safeDisplay(label)}`);
    draw();
    const timer = setInterval(draw, 100);
    try { return await work(); }
    finally { clearInterval(timer); process.stderr.write('\r\x1b[2K'); }
  }
}
