'use strict';
// Incremental Server-Sent-Events parser (pure). Feed it text chunks; it returns completed events.

class SSEParser {
  constructor() { this.buf = ''; this.name = null; this.data = []; this.id = null; }

  /** @returns {{name:string, data:string, id:string|null}[]} */
  push(chunk) {
    this.buf += chunk;
    const out = [];
    let i;
    while ((i = this.buf.search(/\r\n|\n|\r/)) !== -1) {
      const m = /^(\r\n|\n|\r)/.exec(this.buf.slice(i));
      const line = this.buf.slice(0, i);
      // A lone \r at the very end could be half of \r\n: wait for more input.
      if (m[1] === '\r' && i + 1 === this.buf.length) break;
      this.buf = this.buf.slice(i + m[1].length);
      const ev = this._line(line);
      if (ev) out.push(ev);
    }
    return out;
  }

  _line(line) {
    if (line === '') {
      if (!this.data.length && this.name === null) return null;
      const ev = { name: this.name || 'message', data: this.data.join('\n'), id: this.id };
      this.name = null; this.data = [];
      return ev;
    }
    if (line.startsWith(':')) return null; // comment / keep-alive
    const c = line.indexOf(':');
    const field = c === -1 ? line : line.slice(0, c);
    let value = c === -1 ? '' : line.slice(c + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.name = value;
    else if (field === 'data') this.data.push(value);
    else if (field === 'id') this.id = value;
    return null;
  }
}

module.exports = { SSEParser };
