'use strict';

// A Tuya 3.3 light on a local TCP port, with switches for the ways real ones misbehave.

const net = require('node:net');
const { MessageParser, CommandType } = require('tuyapi/lib/message-parser');

const KEY = '0123456789abcdef';

class FakeLight {
  constructor(id, dps = {}) {
    this.id = id;
    this.key = KEY;
    this.dps = { 20: true, 21: 'white', 22: 1000, 23: 500, 24: '000003e803e8', ...dps };
    this.commands = [];
    this.ignoreCommands = 0; // acknowledge this many commands without acting on them
    this.frozen = false;     // keep sockets open but never answer
    this.sockets = new Set();
    this.parser = new MessageParser({ key: KEY, version: '3.3' });
  }

  async powerOn() {
    this.server = net.createServer((socket) => this.accept(socket));
    await new Promise((resolve) => { this.server.listen(this.port || 0, '127.0.0.1', resolve); });
    this.port = this.server.address().port;
    return this;
  }

  async powerOff() {
    this.sockets.forEach((s) => s.destroy());
    await new Promise((resolve) => { this.server.close(resolve); });
  }

  accept(socket) {
    this.sockets.add(socket);
    const frozen = this.frozen;
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    socket.on('data', (data) => {
      if (frozen || this.frozen) return;
      for (const packet of this.parser.parse(data)) this.handle(socket, packet);
    });
  }

  handle(socket, { commandByte, sequenceN, payload }) {
    const reply = (command, data) => socket.write(this.parser.encode({ data, commandByte: command, sequenceN }));
    if (commandByte === CommandType.HEART_BEAT) reply(CommandType.HEART_BEAT, Buffer.alloc(0));
    if (commandByte === CommandType.DP_QUERY) reply(CommandType.DP_QUERY, { devId: this.id, dps: { ...this.dps } });
    if (commandByte === CommandType.CONTROL) {
      this.commands.push(payload.dps);
      if (this.ignoreCommands > 0) { this.ignoreCommands--; return; }
      // Like the real thing, push only what changed.
      const changed = Object.fromEntries(Object.entries(payload.dps).filter(([k, v]) => this.dps[k] !== v));
      Object.assign(this.dps, changed);
      if (Object.keys(changed).length) reply(CommandType.STATUS, { devId: this.id, dps: changed });
    }
  }

  /** What a person looking at the light would see. */
  get looks() {
    if (!this.dps[20]) return 'off';
    return this.dps[21] === 'colour' ? `colour ${this.dps[24]}` : `white ${this.dps[22]}/${this.dps[23]}`;
  }
}

module.exports = { FakeLight };
