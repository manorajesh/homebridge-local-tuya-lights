'use strict';

// Drives the plugin the way HomeKit does, against fake lights speaking the real protocol.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { FakeLight } = require('./fake-light');

const registerPlugin = require(process.env.PLUGIN || '..');

const PURPLE = { Hue: 280, Saturation: 80 };
const GREEN = { Hue: 120, Saturation: 100 };
const looksPurple = (bright = '03e8') => `colour 01180320${bright}`;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(check, ms, what) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`not within ${ms} ms: ${what()}`);
    await sleep(20);
  }
}

class FakeCharacteristic {
  setProps() { return this; }
  onGet(fn) { this.get = fn; return this; }
  onSet(fn) { this.set = fn; return this; }
}

class FakeService {
  constructor() { this.chars = {}; this.shown = {}; }
  getCharacteristic(name) { return (this.chars[name] ??= new FakeCharacteristic()); }
  removeCharacteristic(name) { delete this.chars[name]; return this; }
  setCharacteristic() { return this; }
  updateCharacteristic(name, value) { this.shown[name] = value; return this; }
}

class HapStatusError extends Error {}

class FakeAdaptiveLighting {
  constructor() { this.active = false; }
  isAdaptiveLightingActive() { return this.active; }
  disableAdaptiveLighting() { this.active = false; }
}

/** Start the plugin with these lights. Returns a handle per light plus group(), which writes to all of them. */
async function start(t, lights, config = {}) {
  const api = new EventEmitter();
  const accessories = [];
  Object.assign(api, {
    hap: {
      uuid: { generate: (id) => id },
      Service: { AccessoryInformation: 'info', Lightbulb: 'bulb' },
      Characteristic: new Proxy({}, { get: (_, name) => name }),
      ColorUtils: { colorTemperatureToHueAndSaturation: () => ({ hue: 30, saturation: 20 }) },
      HAPStatus: {},
      HapStatusError,
      AdaptiveLightingController: FakeAdaptiveLighting,
      AdaptiveLightingControllerMode: {},
    },
    platformAccessory: class {
      constructor(name) { this.displayName = name; this.context = {}; this.services = {}; accessories.push(this); }
      getService(s) { return (this.services[s] ??= new FakeService()); }
      configureController(c) { this.adaptive = c; }
    },
    registerPlatformAccessories() {},
    registerPlatform: (_, __, Platform) => {
      const say = (level) => (msg) => process.env.VERBOSE && console.log(level, msg);
      const log = { info: say('info'), warn: say('warn'), debug: say('debug'), error: say('error') };
      t.platform = new Platform(log, {
        ...config,
        devices: lights.map((l) => ({ name: l.id, id: l.id, key: l.key, ip: '127.0.0.1', port: l.port })),
      }, api);
    },
  });
  registerPlugin(api);
  api.emit('didFinishLaunching');
  t.after(async () => {
    api.emit('shutdown');
    await Promise.all(lights.map((l) => l.powerOff()));
  });

  const handles = t.platform.lights.map((light, i) => {
    const bulb = accessories[i].services.bulb;
    return {
      light,
      shown: bulb.shown,
      adaptive: accessories[i].adaptive,
      get: (name) => bulb.chars[name].get(),
      write: (values, context) => Promise.allSettled(Object.entries(values).map(([k, v]) => bulb.chars[k].set(v, context))),
    };
  });
  await until(() => handles.every((h) => h.light.connected), 3000, () => 'lights did not connect');
  await sleep(100);
  handles.group = (values) => Promise.all(handles.map((h) => h.write(values)));
  return handles;
}

const four = (dps) => Promise.all([2, 3, 4, 5].map((n, i) => new FakeLight(`light ${n}`, dps && dps(i)).powerOn()));
const allLook = (lights, look) => () => lights.every((l) => l.looks === look);
const describe = (lights) => () => lights.map((l) => l.looks).join(' | ');

test('a group changes colour together', async (t) => {
  const lights = await four();
  const hk = await start(t, lights);
  const results = await hk.group(PURPLE);
  assert.ok(results.flat().every((r) => r.status === 'fulfilled'));
  await until(allLook(lights, looksPurple()), 500, describe(lights));
});

test('single-hue lights omit color controls and never receive color data points', async (t) => {
  const lights = await four();
  const hk = await start(t, lights, { supportsColor: false, supportsColorTemperature: false });
  assert.equal(hk[0].adaptive, undefined);
  assert.equal(hk[0].light.service.chars.ColorTemperature, undefined);
  assert.equal(hk[0].light.service.chars.Hue, undefined);
  assert.equal(hk[0].light.service.chars.Saturation, undefined);

  await hk[0].write({ Brightness: 30 });
  await until(() => lights[0].dps[22] === 300, 500, describe(lights));
  assert.ok(lights[0].commands.length > 0);
  assert.ok(lights[0].commands.every((command) => !('21' in command) && !('23' in command) && !('24' in command)));
});

test('color-temperature-only lights expose white control without RGB controls', async (t) => {
  const lights = await four();
  const hk = await start(t, lights, { supportsColor: false });
  assert.ok(hk[0].adaptive);
  assert.ok(hk[0].light.service.chars.ColorTemperature);
  assert.equal(hk[0].light.service.chars.Hue, undefined);
  assert.equal(hk[0].light.service.chars.Saturation, undefined);

  await hk[0].write({ ColorTemperature: 370 });
  assert.ok(lights[0].commands.some((command) => '23' in command && !('24' in command)));
});

test('color-only lights omit color-temperature control and data point', async (t) => {
  const lights = await four();
  const hk = await start(t, lights, { supportsColorTemperature: false });
  assert.equal(hk[0].adaptive, undefined);
  assert.equal(hk[0].light.service.chars.ColorTemperature, undefined);
  assert.ok(hk[0].light.service.chars.Hue);
  assert.ok(hk[0].light.service.chars.Saturation);

  await hk[0].write(PURPLE);
  assert.ok(lights[0].commands.some((command) => '24' in command && !('23' in command)));
});

test('brightness carries over from white, so the group stays even', async (t) => {
  // Each light remembers a different colour brightness from before.
  const lights = await four((i) => ({ 22: 300, 24: `000003e8${(100 + i * 200).toString(16).padStart(4, '0')}` }));
  const hk = await start(t, lights);
  await hk.group(PURPLE);
  await until(allLook(lights, looksPurple('012c')), 500, describe(lights));
  assert.equal(hk[0].shown.Brightness, 30);
  await hk.group({ ColorTemperature: 370 });
  await until(allLook(lights, 'white 300/0'), 500, describe(lights));
});

test('lights that are briefly offline get the colour when they return', async (t) => {
  const lights = await four();
  const hk = await start(t, lights);
  await lights[0].powerOff();
  await lights[3].powerOff();
  await sleep(100);
  const results = await hk.group(PURPLE);
  assert.ok(results.flat().every((r) => r.status === 'fulfilled'), 'no "No Response" for a short dropout');
  await lights[0].powerOn();
  await lights[3].powerOn();
  await until(allLook(lights, looksPurple()), 8000, describe(lights));
});

test('only the newest colour is applied after an outage', async (t) => {
  const lights = await four();
  const hk = await start(t, lights);
  await lights[1].powerOff();
  await sleep(100);
  await hk.group(GREEN);
  await hk.group(PURPLE);
  await lights[1].powerOn();
  await until(allLook(lights, looksPurple()), 8000, describe(lights));
  assert.equal(lights[1].commands.length, 1);
});

test('a light that ignores a command is told again', async (t) => {
  const lights = await four();
  const hk = await start(t, lights);
  lights[2].ignoreCommands = 2;
  await hk.group(PURPLE);
  await until(allLook(lights, looksPurple()), 3000, describe(lights));
});

test('a frozen connection is replaced and the command still arrives', async (t) => {
  const lights = await four();
  const hk = await start(t, lights);
  lights[1].frozen = true;
  setTimeout(() => { lights[1].frozen = false; }, 1000);
  // The old socket never recovers; only a new one works.
  lights[1].sockets.forEach((s) => s.removeAllListeners('data'));
  await hk.group(PURPLE);
  await until(allLook(lights, looksPurple()), 8000, describe(lights));
});

test('dragging across the colour wheel ends on the final colour without flooding the light', async (t) => {
  const lights = await four();
  const hk = await start(t, lights);
  for (let hue = 0; hue < 280; hue += 10) { hk.group({ Hue: hue, Saturation: 100 }); await sleep(50); }
  await hk.group(PURPLE);
  await until(allLook(lights, looksPurple()), 2000, describe(lights));
  assert.equal(hk[0].shown.Hue, 280);
});

test('hue and saturation arriving separately end on the right colour', async (t) => {
  const lights = await four();
  const hk = await start(t, lights);
  hk.group({ Hue: PURPLE.Hue });
  await sleep(60);
  await hk.group({ Saturation: PURPLE.Saturation });
  await until(allLook(lights, looksPurple()), 1000, describe(lights));
});

test('off wins over an undelivered colour', async (t) => {
  const lights = await four();
  const hk = await start(t, lights);
  await lights[0].powerOff();
  await sleep(100);
  hk.group(PURPLE);
  await sleep(200);
  await hk.group({ On: false });
  await lights[0].powerOn();
  await until(allLook(lights, 'off'), 8000, describe(lights));
});

test('Adaptive Lighting does not turn on a light that is off, or undo a colour', async (t) => {
  const lights = await four(() => ({ 20: false }));
  const hk = await start(t, lights);
  for (const h of hk) { h.adaptive.active = true; await h.write({ ColorTemperature: 370 }, { controller: h.adaptive }); }
  assert.ok(allLook(lights, 'off')(), describe(lights)());
  assert.ok(hk.every((h) => h.adaptive.active), 'its own writes leave it on');
  assert.ok(lights.every((l) => l.commands.every((c) => !('20' in c) && !('21' in c))));

  hk.group(PURPLE);
  assert.ok(hk.every((h) => !h.adaptive.active), 'a colour stops it immediately');
  await until(allLook(lights, looksPurple()), 1000, describe(lights));
});

test('"No Response" appears only after a real outage, and clears on return', async (t) => {
  const lights = await four();
  const hk = await start(t, lights);
  await sleep(100);
  await lights[0].powerOff();
  await sleep(200);
  assert.equal(hk[0].get('On'), true, 'short dropout is not reported');
  hk[0].light.offlineSince -= 31_000;
  assert.throws(() => hk[0].get('On'), HapStatusError);
  assert.equal((await hk[0].write(PURPLE))[0].status, 'rejected');
  await lights[0].powerOn();
  await until(() => lights[0].looks === looksPurple(), 8000, describe(lights));
  assert.equal(hk[0].get('On'), true);
});

test('a write from long ago is not applied when the light returns', async (t) => {
  const lights = await four();
  const hk = await start(t, lights);
  await lights[0].powerOff();
  await sleep(100);
  await hk.group(PURPLE);
  hk[0].light.intentAt -= 61_000;
  await lights[0].powerOn();
  await until(() => hk[0].light.connected, 8000, describe(lights));
  await sleep(500);
  assert.equal(lights[0].looks, 'white 1000/500');
  assert.equal(hk[0].shown.Hue, 30, 'HomeKit shows the real state');
});
