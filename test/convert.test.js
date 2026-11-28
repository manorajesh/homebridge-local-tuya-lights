'use strict';
const assert = require('node:assert/strict');
const c = require('../lib/convert');

// Brightness
assert.equal(c.pctToRaw(100), 1000);
assert.equal(c.pctToRaw(0), 10);
assert.equal(c.pctToRaw(1), 10);
assert.equal(c.rawToPct(10), 1);
assert.equal(c.rawToPct(1000), 100);

// Colour encoding round trip (device sends local colour as hex)
assert.equal(c.encodeColour(0, 1000, 1000), '000003e803e8');
assert.deepEqual(c.decodeColour('000003e803e8'), { h: 0, s: 1000, v: 1000 });
assert.deepEqual(c.decodeColour(c.encodeColour(240, 500, 750)), { h: 240, s: 500, v: 750 });
assert.deepEqual(c.decodeColour('{"h":120,"s":800,"v":600}'), { h: 120, s: 800, v: 600 });
assert.equal(c.decodeColour(''), null);

// Colour temperature: HIGHER mired = WARMER = Tuya 0  (the old plugin had this backwards)
const t = c.makeTempConverter(2700, 6500);
assert.equal(t.minMired, 154);
assert.equal(t.maxMired, 370);
assert.equal(t.miredToTemp(370), 0, 'warmest mired -> tuya 0');
assert.equal(t.miredToTemp(154), 1000, 'coolest mired -> tuya 1000');
assert.equal(t.tempToMired(0), 370);
assert.equal(t.tempToMired(1000), 154);
assert.equal(t.miredToTemp(500), 0, 'out-of-range warm clamps');
for (const m of [154, 200, 250, 300, 370]) assert.ok(Math.abs(t.tempToMired(t.miredToTemp(m)) - m) <= 1, `round trip ${m}`);

// Hue mapping: identity by default, calibrated when points are given
const id = c.makeHueMapper();
assert.equal(id.toDevice(200), 200);
const cal = c.makeHueMapper([{ homekit: 0, device: 0 }, { homekit: 60, device: 45 }, { homekit: 120, device: 120 }]);
assert.equal(cal.toDevice(60), 45);
assert.equal(cal.toDevice(30), 23);
assert.equal(cal.toHomeKit(45), 60);
assert.equal(cal.toDevice(240), 240);
assert.equal(cal.toDevice(350), 350);

console.log('all conversion tests passed');
