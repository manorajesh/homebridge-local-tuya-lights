'use strict';

// Pure logic for combining what a light last reported with what HomeKit has asked for.
//
// `reported` is the light's state in Tuya units: { on, mode, bright, temp, h, s, v }.
// `intent` holds unconfirmed HomeKit writes in HomeKit units: { on, brightness, hue, sat, mired }, all optional.

const { clamp, pctToRaw, rawToPct, encodeColour, decodeColour } = require('./convert');

/** Fold a batch of HomeKit writes into the outstanding intent. The newest write wins. */
function mergeIntent(intent, change) {
  if (change.on === false) return { on: false };
  const next = { ...intent, ...change };
  const colour = change.hue !== undefined || change.sat !== undefined;
  if (colour) delete next.mired;
  else if (change.mired !== undefined) { delete next.hue; delete next.sat; }
  // Adjusting a light that was just told to turn off turns it back on, except for colour temperature
  // alone: Adaptive Lighting keeps sending that to lights that are off.
  if (next.on === false && change.on === undefined && (colour || change.brightness !== undefined)) next.on = true;
  return next;
}

/** The state the light should end up in once `intent` is applied. */
function targetState(reported, intent, conv) {
  const t = { ...reported };
  if (!intent) return t;
  if (intent.on === false) return { ...t, on: false };

  const colour = intent.hue !== undefined || intent.sat !== undefined;
  const adjusts = colour || intent.mired !== undefined || intent.brightness !== undefined;
  if (colour) t.mode = 'colour';
  // Scene/music modes have no HomeKit equivalent; any adjustment there drops back to white.
  else if (intent.mired !== undefined || (adjusts && t.mode !== 'colour')) t.mode = 'white';

  if (intent.hue !== undefined) t.h = conv.hue.toDevice(intent.hue);
  if (intent.sat !== undefined) t.s = clamp(Math.round(intent.sat * 10), 0, 1000);
  if (intent.mired !== undefined) t.temp = conv.temp.miredToTemp(intent.mired);

  // The light stores separate white and colour brightnesses, but HomeKit has only one, so carry it
  // across a mode change. Otherwise each light in a group jumps to its own old brightness.
  const raw = intent.brightness !== undefined ? pctToRaw(intent.brightness)
    : t.mode !== reported.mode ? brightnessRaw(reported) : undefined;
  if (raw !== undefined) t[t.mode === 'colour' ? 'v' : 'bright'] = Math.max(raw, 10);

  if (intent.on === true || colour || intent.brightness !== undefined) t.on = true;
  return t;
}

/** The smallest Tuya command that takes the light from `reported` to `target`. */
function commandFor(reported, intent, target, dp) {
  if (intent.on === false) return { [dp.on]: false };
  const dps = {};
  const colour = intent.hue !== undefined || intent.sat !== undefined;
  const crossing = target.mode !== reported.mode;
  if (intent.on === true || target.on !== reported.on) dps[dp.on] = target.on;
  // Always name the mode with a colour: a light left in white mode stores the colour without showing it.
  if (colour || crossing) dps[dp.mode] = target.mode;
  if (target.mode === 'colour') {
    if (colour || crossing || intent.brightness !== undefined) dps[dp.colour] = encodeColour(target.h, target.s, target.v);
  } else {
    if (crossing || intent.mired !== undefined) dps[dp.temp] = target.temp;
    if (crossing || intent.brightness !== undefined) dps[dp.bright] = target.bright;
  }
  return dps;
}

/** Whether a value the light reported is the one we sent, allowing for firmware rounding. */
function sameValue(sent, got) {
  if (sent === got) return true;
  if (typeof sent === 'number') return Math.abs(sent - Number(got)) <= 5;
  const a = decodeColour(sent);
  const b = decodeColour(got);
  if (!a || !b) return false;
  const dh = Math.abs(a.h - b.h) % 360;
  return Math.min(dh, 360 - dh) <= 2 && Math.abs(a.s - b.s) <= 10 && Math.abs(a.v - b.v) <= 10;
}

function brightnessRaw(state) {
  return state.mode === 'colour' ? state.v : state.bright;
}

const brightnessPct = (state) => rawToPct(brightnessRaw(state));

module.exports = { mergeIntent, targetState, commandFor, sameValue, brightnessPct };
