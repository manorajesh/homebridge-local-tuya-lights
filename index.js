'use strict';

const TuyAPI = require('tuyapi');
const pkg = require('./package.json');
const { clamp, decodeColour, makeTempConverter, makeHueMapper } = require('./lib/convert');
const { mergeIntent, targetState, commandFor, sameValue, brightnessPct } = require('./lib/state');

const PLUGIN_NAME = 'homebridge-local-tuya-lights';
const PLATFORM_NAME = 'LocalTuyaLights';
// Default Tuya v2 light data points; override per device with `dps` in the config.
const DEFAULT_DP = { on: '20', mode: '21', bright: '22', temp: '23', colour: '24' };

const COALESCE_MS = 40;        // the Home app sends hue/saturation/brightness as separate writes; merge them
const RESYNC_MS = 60_000;      // periodic full status read, in case a push update was missed
const OFFLINE_GRACE_MS = 30_000; // shorter dropouts aren't shown as "No Response"

const ECHO_MS = 400;           // lights normally push their new values right after a command
const STATUS_MS = 2000;        // if not, ask; a light silent for this long has a dead connection
const MAX_TRIES = 4;           // for a light that answers but reports something other than what we sent
const INTENT_TTL_MS = 60_000;  // apply writes made while a light is unreachable if it returns within this time
const REPLY_MS = 2000;         // answer HomeKit by now even if unconfirmed (it warns about plugins after 3 s)

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 5000;
const PONG_TIMEOUT_S = 6;      // tuyapi's default of 2 s drops working connections on slow Wi-Fi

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
    this.supportsColor = dev.supportsColor ?? config.supportsColor ?? true;
    this.supportsColorTemperature = dev.supportsColorTemperature ?? config.supportsColorTemperature ?? true;

    const minK = Number(dev.minKelvin || config.minKelvin || 2700);
    const maxK = Number(dev.maxKelvin || config.maxKelvin || 6500);
    this.temp = makeTempConverter(minK, maxK);
    this.hue = makeHueMapper(dev.hueCalibration || config.hueCalibration);

    // Last state the light itself reported, in Tuya units.
    this.reported = { on: false, mode: 'white', bright: 1000, temp: 500, h: 0, s: 1000, v: 1000 };
    // HomeKit writes the light hasn't confirmed yet, or null. See lib/state.js.
    this.intent = null;
    this.intentAt = 0;
    this.revision = 0;           // bumped on every HomeKit write, to notice newer ones while sending
    this.seen = new Map();       // data points reported since the last command was sent
    this.heard = false;          // whether the light has answered at all since then
    this.onReport = null;        // wakes nextReport()

    this.connected = false;
    this.offlineSince = Date.now();
    this.reconnectDelay = RECONNECT_MIN_MS;
    this.pending = {};
    this.pendingFromUser = false;
    this.waiters = [];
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
      .onGet(() => this.read((s) => s.on))
      .onSet((v, ctx) => this.queue({ on: !!v }, ctx));
    svc.getCharacteristic(Characteristic.Brightness)
      .onGet(() => this.read(brightnessPct))
      .onSet((v, ctx) => this.queue({ brightness: v }, ctx));
    if (this.supportsColorTemperature) {
      svc.getCharacteristic(Characteristic.ColorTemperature)
        .setProps({ minValue: this.temp.minMired, maxValue: this.temp.maxMired })
        .onGet(() => this.read((s) => this.temp.tempToMired(s.temp)))
        .onSet((v, ctx) => this.queue({ mired: v }, ctx));
      // Bring any cached value from the old plugin into the new range before HAP serves it.
      svc.updateCharacteristic(Characteristic.ColorTemperature, this.temp.tempToMired(this.reported.temp));
    } else {
      svc.removeCharacteristic(Characteristic.ColorTemperature);
    }

    if (this.supportsColor) {
      svc.getCharacteristic(Characteristic.Hue)
        .onGet(() => this.read((s) => this.hueSat(s).hue))
        .onSet((v, ctx) => this.queue({ hue: v }, ctx));
      svc.getCharacteristic(Characteristic.Saturation)
        .onGet(() => this.read((s) => this.hueSat(s).saturation))
        .onSet((v, ctx) => this.queue({ sat: v }, ctx));
    } else {
      [Characteristic.Hue, Characteristic.Saturation]
        .forEach((characteristic) => svc.removeCharacteristic(characteristic));
    }

    const wantAL = dev.adaptiveLighting ?? config.adaptiveLighting ?? true;
    if (this.supportsColorTemperature && wantAL) {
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
    if (this.closed || this.device) return;
    const d = new TuyAPI({
      id: this.dev.id,
      key: this.dev.key,
      ip: this.dev.ip,
      port: this.dev.port || 6668,
      version: String(this.dev.version || '3.3'),
      issueGetOnConnect: false,
      issueRefreshOnConnect: false,
    });
    d._responseTimeout = PONG_TIMEOUT_S; // no public option for this
    this.device = d;
    d.on('connected', () => this.handleConnected(d));
    d.on('disconnected', () => this.dropConnection(d, 'disconnected'));
    d.on('error', (e) => this.log.debug(`[${this.name}] ${errorText(e)}`));
    d.on('data', (data) => this.onData(data));
    d.on('dp-refresh', (data) => this.onData(data));
    d.connect().catch((e) => this.dropConnection(d, `connect failed: ${errorText(e)}`));
  }

  async handleConnected(d) {
    // Read the light's real state before sending anything: what a command contains depends on it.
    this.requestStatus(d);
    await this.nextReport(STATUS_MS);
    if (this.device !== d) return;
    this.connected = true;
    this.reconnectDelay = RECONNECT_MIN_MS;
    this.log.info(`[${this.name}] connected (${this.dev.ip})`);
    this.expireIntent();
    this.pushToHomeKit();
    this.sync();
  }

  /** Abandon connection `d` and schedule a new one. Safe to call more than once for the same connection. */
  dropConnection(d, reason) {
    if (this.device !== d) return;
    this.device = null;
    retire(d);
    if (this.connected) {
      this.connected = false;
      this.offlineSince = Date.now();
      this.log.warn(`[${this.name}] ${reason}; will reconnect`);
    } else {
      this.log.debug(`[${this.name}] ${reason}`);
    }
    if (this.onReport) this.onReport();
    if (this.closed) return;
    this.reconnectTimer = setTimeout(() => this.reconnectNow(), this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
  }

  reconnectNow() {
    clearTimeout(this.reconnectTimer);
    this.connect();
  }

  /** Ask for the full state. The answer arrives through onData like any other report. */
  requestStatus(d = this.device) {
    d.get({ schema: true }).catch((e) => this.log.debug(`[${this.name}] status request failed: ${errorText(e)}`));
  }

  resync() {
    if (this.connected) this.requestStatus();
  }

  close() {
    this.closed = true;
    clearInterval(this.resyncTimer);
    clearTimeout(this.reconnectTimer);
    if (this.device) retire(this.device);
    this.device = null;
    this.connected = false;
  }

  // ---------- state from device ----------

  onData(data) {
    if (!data) return;
    this.heard = true;
    if (data.dps && typeof data.dps === 'object') this.onDps(data.dps);
    if (this.onReport) this.onReport();
  }

  onDps(dps) {
    for (const [k, v] of Object.entries(dps)) this.seen.set(k, v);
    const r = this.reported;
    const prevMode = r.mode;
    if (this.dp.on in dps) r.on = !!dps[this.dp.on];
    if (this.dp.mode in dps && typeof dps[this.dp.mode] === 'string') r.mode = dps[this.dp.mode];
    if (this.dp.bright in dps) r.bright = clamp(Number(dps[this.dp.bright]) || 10, 10, 1000);
    if (this.dp.temp in dps) r.temp = clamp(Number(dps[this.dp.temp]) || 0, 0, 1000);
    if (this.dp.colour in dps) {
      const c = decodeColour(dps[this.dp.colour]);
      if (c) Object.assign(r, { h: clamp(c.h, 0, 360), s: clamp(c.s, 0, 1000), v: clamp(c.v, 0, 1000) });
    }
    // Someone switched to colour/scene outside HomeKit (Tuya app, wall control): stop Adaptive Lighting.
    if (!this.intent && prevMode === 'white' && r.mode !== 'white' && this.stopAdaptiveLighting()) {
      this.log.info(`[${this.name}] left white mode outside HomeKit; Adaptive Lighting turned off`);
    }
    this.pushToHomeKit();
  }

  /** What HomeKit should show: the light's own report, with any unconfirmed writes on top. */
  view() {
    return targetState(this.reported, this.intent, this);
  }

  pushToHomeKit() {
    const C = this.Characteristic;
    const s = this.view();
    this.service.updateCharacteristic(C.On, s.on);
    this.service.updateCharacteristic(C.Brightness, brightnessPct(s));
    if (this.supportsColorTemperature) {
      this.service.updateCharacteristic(C.ColorTemperature, this.temp.tempToMired(s.temp));
    }
    if (this.supportsColor) {
      const hs = this.hueSat(s);
      this.service.updateCharacteristic(C.Hue, hs.hue);
      this.service.updateCharacteristic(C.Saturation, hs.saturation);
    }
  }

  /** In colour mode, the real hue/sat; in white mode, the hue/sat of the white point so the Home app tile matches. */
  hueSat(s) {
    if (s.mode === 'colour') {
      return { hue: this.hue.toHomeKit(s.h), saturation: clamp(Math.round(s.s / 10), 0, 100) };
    }
    const hs = this.api.hap.ColorUtils.colorTemperatureToHueAndSaturation(this.temp.tempToMired(s.temp));
    return { hue: Math.round(hs.hue), saturation: Math.round(hs.saturation) };
  }

  unreachable() {
    return !this.connected && Date.now() - this.offlineSince > OFFLINE_GRACE_MS;
  }

  read(fn) {
    if (this.unreachable()) throw this.noResponse();
    return fn(this.view());
  }

  noResponse() {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  // ---------- commands from HomeKit ----------

  queue(change, context) {
    const fromUser = !(this.adaptive && context && context.controller === this.adaptive);
    // HAP turns Adaptive Lighting off only once a colour write has succeeded. Do it now, so its next
    // update can't turn a light white again while the rest of the group changes colour.
    if (fromUser && (change.hue !== undefined || change.sat !== undefined || change.mired !== undefined)) {
      this.stopAdaptiveLighting();
    }
    Object.assign(this.pending, change);
    this.pendingFromUser = this.pendingFromUser || fromUser;
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.flush(), COALESCE_MS);
    return new Promise((resolve, reject) => { this.waiters.push({ resolve, reject }); });
  }

  stopAdaptiveLighting() {
    if (!this.adaptive || !this.adaptive.isAdaptiveLightingActive()) return false;
    this.adaptive.disableAdaptiveLighting();
    return true;
  }

  flush() {
    const change = this.pending;
    const fromUser = this.pendingFromUser;
    const waiters = this.waiters;
    this.pending = {};
    this.pendingFromUser = false;
    this.waiters = [];

    this.expireIntent();
    // Only the user's own writes extend the lifetime; Adaptive Lighting writes every minute.
    if (fromUser || !this.intent) this.intentAt = Date.now();
    this.intent = mergeIntent(this.intent, change);
    this.revision++;
    this.pushToHomeKit();

    // Don't make the user wait out a retry delay.
    if (fromUser && !this.device) this.reconnectNow();
    this.sync();
    this.answer(waiters);
  }

  /** Answer HomeKit once the light confirms, or after REPLY_MS. Delivery carries on in the background. */
  async answer(waiters) {
    const deadline = Date.now() + REPLY_MS;
    while (this.intent && Date.now() < deadline) await sleep(25);
    if (this.unreachable()) waiters.forEach((w) => w.reject(this.noResponse()));
    else waiters.forEach((w) => w.resolve());
  }

  expireIntent() {
    if (this.intent && Date.now() - this.intentAt > INTENT_TTL_MS) this.intent = null;
  }

  /** Send the outstanding intent, one command at a time, until the light reports it has it. */
  async sync() {
    if (this.syncing) return;
    this.syncing = true;
    try {
      let revision;
      let tries = 0;
      let dps;
      for (this.expireIntent(); this.intent && this.connected; this.expireIntent()) {
        const d = this.device;
        if (revision !== this.revision) {
          revision = this.revision;
          tries = 0;
          const target = this.view();
          // Pin the brightness: once the light confirms the mode, the old mode's brightness is forgotten.
          if (target.mode !== this.reported.mode && this.intent.brightness === undefined) {
            this.intent.brightness = brightnessPct(target);
          }
          dps = commandFor(this.reported, this.intent, target, this.dp);
        }
        const result = await this.sendAndConfirm(d, dps, revision);
        if (revision !== this.revision && result !== 'silent') continue; // a newer write replaced this one
        if (result === 'confirmed') {
          this.intent = null;
        } else if (result === 'silent') {
          this.dropConnection(d, 'not answering');
        } else if (++tries >= MAX_TRIES || (dps[this.dp.on] === undefined && !this.reported.on)) {
          // Lights that are off may ignore colour temperature; Adaptive Lighting will send it again.
          const level = this.reported.on ? 'warn' : 'debug';
          this.log[level](`[${this.name}] light did not accept ${JSON.stringify(dps)}`);
          this.intent = null;
          this.pushToHomeKit();
        }
      }
    } catch (e) {
      this.log.error(`[${this.name}] unexpected error while sending: ${errorText(e)}`);
      this.intent = null;
    } finally {
      this.syncing = false;
    }
  }

  /** Resolves to 'confirmed', 'refused' (it answered with other values) or 'silent' (no answer). */
  async sendAndConfirm(d, dps, revision) {
    this.log.debug(`[${this.name}] set ${JSON.stringify(dps)}`);
    this.seen.clear();
    this.heard = false;
    const sent = Object.entries(dps);
    const confirmed = () => sent.every(([k, v]) => this.seen.has(k) && sameValue(v, this.seen.get(k)));

    d.set({ multiple: true, data: dps, shouldWaitForResponse: false })
      .catch((e) => this.log.debug(`[${this.name}] send failed: ${errorText(e)}`));
    if (await this.waitFor(confirmed, ECHO_MS, d)) return 'confirmed';
    // It heard this one and there's a newer write to send instead.
    if (this.heard && revision !== this.revision) return 'refused';

    // Lights only push values that changed, so read the rest back.
    if (this.device !== d) return 'silent';
    this.seen.clear();
    this.requestStatus(d);
    const answered = () => sent.every(([k]) => this.seen.has(k));
    if (await this.waitFor(answered, STATUS_MS, d)) return confirmed() ? 'confirmed' : 'refused';
    return this.heard && this.device === d ? 'refused' : 'silent';
  }

  /** Wait until `test` passes, re-checking on every report. False on timeout or if connection `d` is lost. */
  async waitFor(test, ms, d) {
    const deadline = Date.now() + ms;
    while (!test()) {
      const left = deadline - Date.now();
      if (left <= 0 || this.device !== d) return false;
      await this.nextReport(left);
    }
    return true;
  }

  /** Resolves on the next message from the light, when the connection drops, or after `ms`. */
  nextReport(ms) {
    return new Promise((resolve) => {
      const previous = this.onReport;
      const done = () => {
        clearTimeout(timer);
        if (this.onReport === done) this.onReport = null;
        if (previous) previous();
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.onReport = done;
    });
  }
}

/** Close a tuyapi connection for good. Late errors still need a listener, or they'd crash Homebridge. */
function retire(d) {
  d.removeAllListeners();
  d.on('error', () => {});
  d.disconnect();
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const errorText = (e) => (e && e.message ? e.message : String(e));
