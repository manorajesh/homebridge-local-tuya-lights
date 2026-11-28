'use strict';

const TuyAPI = require('tuyapi');
const pkg = require('./package.json');
const {
  clamp, pctToRaw, rawToPct, encodeColour, decodeColour, makeTempConverter, makeHueMapper,
} = require('./lib/convert');

const PLUGIN_NAME = 'homebridge-local-tuya-lights';
const PLATFORM_NAME = 'LocalTuyaLights';
// Default Tuya v2 light data points; override per device with `dps` in the config.
const DEFAULT_DP = { on: '20', mode: '21', bright: '22', temp: '23', colour: '24' };

const COALESCE_MS = 40;        // the Home app sends hue/saturation/brightness as separate writes; merge them
const SEND_TIMEOUT_MS = 5000;
const RESYNC_MS = 60_000;      // periodic full status read, in case a push update was missed
const OFFLINE_GRACE_MS = 30_000;

module.exports = (api) => api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, LocalTuyaLightsPlatform);

class LocalTuyaLightsPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cached = new Map();
    this.lights = [];
    api.on('didFinishLaunching', () => this.setup());
    api.on('shutdown', () => this.lights.forEach((l) => l.close()));
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  setup() {
    const wanted = new Set();
    for (const dev of this.config.devices || []) {
      if (!dev || !dev.id || !dev.key || !dev.ip) {
        this.log.warn(`Skipping "${(dev && (dev.name || dev.id)) || 'unnamed'}": id, key and ip are all required.`);
        continue;
      }
      // Same UUID scheme as homebridge-tuya-platform, so existing HomeKit accessories carry over.
      const uuid = this.api.hap.uuid.generate(dev.id);
      wanted.add(uuid);
      let accessory = this.cached.get(uuid);
      const isNew = !accessory;
      if (isNew) accessory = new this.api.platformAccessory(dev.name || dev.id, uuid);
      this.lights.push(new LocalTuyaLight(this, accessory, dev));
      if (isNew) {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.log.info(`Added new accessory: ${accessory.displayName}`);
      }
    }
    const stale = [...this.cached.values()].filter((a) => !wanted.has(a.UUID));
    if (stale.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      stale.forEach((a) => this.log.info(`Removed accessory no longer in config: ${a.displayName}`));
    }
  }
}

class LocalTuyaLight {
  constructor(platform, accessory, dev) {
    const { api, log, config } = platform;
    const { Service, Characteristic } = api.hap;
    this.api = api;
    this.log = log;
    this.accessory = accessory;
    this.dev = dev;
    this.name = dev.name || accessory.displayName;
    this.Characteristic = Characteristic;
    this.dp = Object.fromEntries(Object.entries({ ...DEFAULT_DP, ...(dev.dps || {}) }).map(([k, v]) => [k, String(v)]));

    const minK = Number(dev.minKelvin || config.minKelvin || 2700);
    const maxK = Number(dev.maxKelvin || config.maxKelvin || 6500);
    this.temp = makeTempConverter(minK, maxK);
    this.hue = makeHueMapper(dev.hueCalibration || config.hueCalibration);

    // Last known device state, in Tuya units.
    this.state = { on: false, mode: 'white', bright: 1000, temp: 500, h: 0, s: 1000, v: 1000 };
    this.connected = false;
    this.lastSeen = 0;
    this.pending = {};
    this.waiters = [];
    this.flushTimer = null;
    this.reconnectDelay = 5000;
    this.closed = false;

    accessory.context.deviceId = dev.id;
    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, dev.manufacturer || 'Tuya')
      .setCharacteristic(Characteristic.Model, dev.model || 'RGB+CCT Light')
      .setCharacteristic(Characteristic.SerialNumber, dev.id)
      .setCharacteristic(Characteristic.FirmwareRevision, pkg.version);

    const svc = accessory.getService(Service.Lightbulb) || accessory.addService(Service.Lightbulb, this.name);
    this.service = svc;

    svc.getCharacteristic(Characteristic.On)
      .onGet(() => this.read(() => this.state.on))
      .onSet((v) => this.queue({ on: !!v }));
    svc.getCharacteristic(Characteristic.Brightness)
      .onGet(() => this.read(() => this.brightnessPct()))
      .onSet((v) => this.queue({ brightness: v }));
    svc.getCharacteristic(Characteristic.ColorTemperature)
      .setProps({ minValue: this.temp.minMired, maxValue: this.temp.maxMired })
      .onGet(() => this.read(() => this.temp.tempToMired(this.state.temp)))
      .onSet((v) => this.queue({ mired: v }));
    svc.getCharacteristic(Characteristic.Hue)
      .onGet(() => this.read(() => this.hueSat().hue))
      .onSet((v) => this.queue({ hue: v }));
    svc.getCharacteristic(Characteristic.Saturation)
      .onGet(() => this.read(() => this.hueSat().saturation))
      .onSet((v) => this.queue({ sat: v }));

    // Bring any cached value from the old plugin into the new range before HAP serves it.
    svc.updateCharacteristic(Characteristic.ColorTemperature, this.temp.tempToMired(this.state.temp));

    const wantAL = dev.adaptiveLighting ?? config.adaptiveLighting ?? true;
    if (wantAL) {
      this.adaptive = new api.hap.AdaptiveLightingController(svc, {
        controllerMode: api.hap.AdaptiveLightingControllerMode.AUTOMATIC,
      });
      accessory.configureController(this.adaptive);
    }

    this.connect();
    this.resyncTimer = setInterval(() => this.resync(), RESYNC_MS);
  }

  // ---------- device connection ----------

  connect() {
    if (this.closed) return;
    const d = new TuyAPI({
      id: this.dev.id,
      key: this.dev.key,
      ip: this.dev.ip,
      version: String(this.dev.version || '3.3'),
      issueGetOnConnect: true,
      issueRefreshOnConnect: false,
    });
    this.device = d;
    d.on('connected', () => {
      this.connected = true;
      this.lastSeen = Date.now();
      this.reconnectDelay = 5000;
      this.log.info(`[${this.name}] connected (${this.dev.ip})`);
    });
    d.on('disconnected', () => {
      if (this.connected) this.log.warn(`[${this.name}] disconnected; will reconnect`);
      this.connected = false;
      this.scheduleReconnect();
    });
    d.on('error', (e) => this.log.debug(`[${this.name}] ${e && e.message ? e.message : e}`));
    d.on('data', (data) => this.onDps(data && data.dps));
    d.on('dp-refresh', (data) => this.onDps(data && data.dps));
    d.connect().catch((e) => {
      this.log.debug(`[${this.name}] connect failed: ${e && e.message ? e.message : e}`);
      this.connected = false;
      this.scheduleReconnect();
    });
  }

  scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 60_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      try { this.device && this.device.removeAllListeners() && this.device.disconnect(); } catch { /* ignore */ }
      this.connect();
    }, delay);
  }

  async resync() {
    if (!this.connected) return;
    try {
      const dps = await withTimeout(this.device.get({ schema: true }), SEND_TIMEOUT_MS);
      this.onDps(dps && dps.dps);
    } catch (e) {
      this.log.debug(`[${this.name}] resync failed: ${e.message}`);
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.resyncTimer);
    clearTimeout(this.reconnectTimer);
    try { this.device && this.device.disconnect(); } catch { /* ignore */ }
  }

  // ---------- state from device ----------

  onDps(dps) {
    if (!dps || typeof dps !== 'object') return;
    this.lastSeen = Date.now();
    const s = this.state;
    const prevMode = s.mode;
    if (this.dp.on in dps) s.on = !!dps[this.dp.on];
    if (this.dp.mode in dps && typeof dps[this.dp.mode] === 'string') s.mode = dps[this.dp.mode];
    if (this.dp.bright in dps) s.bright = clamp(Number(dps[this.dp.bright]) || 10, 10, 1000);
    if (this.dp.temp in dps) s.temp = clamp(Number(dps[this.dp.temp]) || 0, 0, 1000);
    if (this.dp.colour in dps) {
      const c = decodeColour(dps[this.dp.colour]);
      if (c) Object.assign(s, { h: clamp(c.h, 0, 360), s: clamp(c.s, 0, 1000), v: clamp(c.v, 0, 1000) });
    }
    // Someone switched to colour/scene outside HomeKit (Tuya app, wall control): stop Adaptive Lighting.
    if (prevMode === 'white' && s.mode !== 'white' && this.adaptive && this.adaptive.isAdaptiveLightingActive()) {
      this.adaptive.disableAdaptiveLighting();
      this.log.info(`[${this.name}] left white mode outside HomeKit; Adaptive Lighting turned off`);
    }
    this.pushToHomeKit();
  }

  pushToHomeKit() {
    const C = this.Characteristic;
    const hs = this.hueSat();
    this.service.updateCharacteristic(C.On, this.state.on);
    this.service.updateCharacteristic(C.Brightness, this.brightnessPct());
    this.service.updateCharacteristic(C.ColorTemperature, this.temp.tempToMired(this.state.temp));
    this.service.updateCharacteristic(C.Hue, hs.hue);
    this.service.updateCharacteristic(C.Saturation, hs.saturation);
  }

  brightnessPct() {
    return rawToPct(this.state.mode === 'colour' ? this.state.v : this.state.bright);
  }

  /** In colour mode, the real hue/sat; in white mode, the hue/sat of the white point so the Home app tile matches. */
  hueSat() {
    if (this.state.mode === 'colour') {
      return { hue: this.hue.toHomeKit(this.state.h), saturation: clamp(Math.round(this.state.s / 10), 0, 100) };
    }
    const hs = this.api.hap.ColorUtils.colorTemperatureToHueAndSaturation(this.temp.tempToMired(this.state.temp));
    return { hue: Math.round(hs.hue), saturation: Math.round(hs.saturation) };
  }

  read(fn) {
    if (!this.connected && this.lastSeen && Date.now() - this.lastSeen > OFFLINE_GRACE_MS) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return fn();
  }

  // ---------- commands from HomeKit ----------

  queue(change) {
    Object.assign(this.pending, change);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      clearTimeout(this.flushTimer);
      this.flushTimer = setTimeout(() => this.flush(), COALESCE_MS);
    });
  }

  async flush() {
    const p = this.pending;
    const waiters = this.waiters;
    this.pending = {};
    this.waiters = [];
    try {
      const dps = this.buildCommand(p);
      if (Object.keys(dps).length) await this.send(dps);
      waiters.forEach((w) => w.resolve());
    } catch (e) {
      this.log.warn(`[${this.name}] command failed: ${e.message}`);
      const err = new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      waiters.forEach((w) => w.reject(err));
    }
  }

  /** Turn a batch of HomeKit changes into one Tuya command, updating our state optimistically. */
  buildCommand(p) {
    const s = this.state;
    const dps = {};
    if (p.on === false) {
      s.on = false;
      return { [this.dp.on]: false };
    }
    if (p.on === true) { dps[this.dp.on] = true; s.on = true; }

    const wantsColour = p.hue !== undefined || p.sat !== undefined;
    const wantsWhite = !wantsColour && p.mired !== undefined;
    // Scene/music modes have no HomeKit equivalent; any adjustment there drops back to white.
    const current = s.mode === 'colour' ? 'colour' : 'white';
    const mode = wantsColour ? 'colour' : wantsWhite ? 'white' : current;

    if (mode === 'colour') {
      if (p.hue !== undefined) s.h = this.hue.toDevice(p.hue);
      if (p.sat !== undefined) s.s = clamp(Math.round(p.sat * 10), 0, 1000);
      if (p.brightness !== undefined) s.v = pctToRaw(p.brightness);
      if (s.v < 10) s.v = 10;
      if (wantsColour || p.brightness !== undefined || s.mode !== 'colour') {
        dps[this.dp.colour] = encodeColour(s.h, s.s, s.v);
      }
    } else {
      if (p.mired !== undefined) { s.temp = this.temp.miredToTemp(p.mired); dps[this.dp.temp] = s.temp; }
      if (p.brightness !== undefined) { s.bright = pctToRaw(p.brightness); dps[this.dp.bright] = s.bright; }
      if (s.mode !== 'white') { dps[this.dp.temp] = s.temp; dps[this.dp.bright] = s.bright; }
    }
    if (s.mode !== mode) { dps[this.dp.mode] = mode; s.mode = mode; }
    // Setting brightness/colour on a light that's off should also turn it on, like other HomeKit lights.
    if (!s.on && Object.keys(dps).length && p.on === undefined && (wantsColour || p.brightness !== undefined)) {
      dps[this.dp.on] = true;
      s.on = true;
    }
    if (Object.keys(dps).length) setImmediate(() => this.pushToHomeKit());
    return dps;
  }

  async send(dps) {
    if (!this.connected || !this.device) throw new Error('not connected');
    this.log.debug(`[${this.name}] set ${JSON.stringify(dps)}`);
    await withTimeout(this.device.set({ multiple: true, data: dps, shouldWaitForResponse: false }), SEND_TIMEOUT_MS);
  }
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms); }),
  ]);
}
