'use strict';

// Pure conversion helpers between HomeKit values and Tuya "dj" v2 data points.
//
// Tuya v2 light data points used here:
//   20 switch_led       boolean
//   21 work_mode        "white" | "colour" | "scene" | "music"
//   22 bright_value_v2  10..1000  (brightness in white mode)
//   23 temp_value_v2    0..1000   (0 = warmest, 1000 = coolest)
//   24 colour_data_v2   hex "hhhhssssvvvv": h 0..360, s 0..1000, v 0..1000
//
// HomeKit:
//   Brightness        0..100 %
//   ColorTemperature  mireds (1,000,000 / kelvin) — HIGHER mired = WARMER
//   Hue               0..360
//   Saturation        0..100 %

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/** HomeKit brightness % -> Tuya 10..1000 (never 0, which some lights treat as off). */
const pctToRaw = (pct) => clamp(Math.round(pct * 10), 10, 1000);

/** Tuya 0..1000 -> HomeKit brightness %, minimum 1 so the Home app never shows 0% while on. */
const rawToPct = (raw) => clamp(Math.round(raw / 10), 1, 100);

/** Encode h/s/v into the 12-hex-digit string the device expects locally. */
function encodeColour(h, s, v) {
  return [h, s, v].map((n) => Math.round(n).toString(16).padStart(4, '0')).join('');
}

/** Decode the device's colour string. Accepts the local hex form and the cloud JSON form. */
function decodeColour(value) {
  if (typeof value !== 'string' || value === '') return null;
  if (value.trim().startsWith('{')) {
    try {
      const o = JSON.parse(value);
      return { h: Number(o.h) || 0, s: Number(o.s) || 0, v: Number(o.v) || 0 };
    } catch {
      return null;
    }
  }
  if (/^[0-9a-f]{12}$/i.test(value)) {
    return {
      h: parseInt(value.slice(0, 4), 16),
      s: parseInt(value.slice(4, 8), 16),
      v: parseInt(value.slice(8, 12), 16),
    };
  }
  return null;
}

/**
 * Colour-temperature mapping for a light whose white range is minK..maxK kelvin.
 * Tuya temp 0 = minK (warm), 1000 = maxK (cool). Interpolates in kelvin.
 */
function makeTempConverter(minK, maxK) {
  const minMired = Math.ceil(1e6 / maxK);
  const maxMired = Math.floor(1e6 / minK);
  return {
    minMired,
    maxMired,
    miredToTemp(mired) {
      // Snap the ends: mired limits are rounded, so they don't land exactly on minK/maxK.
      if (mired >= maxMired) return 0;
      if (mired <= minMired) return 1000;
      const k = 1e6 / mired;
      return clamp(Math.round(((k - minK) / (maxK - minK)) * 1000), 0, 1000);
    },
    tempToMired(temp) {
      const k = minK + (clamp(temp, 0, 1000) / 1000) * (maxK - minK);
      return clamp(Math.round(1e6 / k), minMired, maxMired);
    },
  };
}

/**
 * Optional hue calibration: a list of {homekit, device} points, interpolated piecewise-linearly
 * around the colour wheel. Lets you correct LEDs whose hues don't match the Home app's wheel
 * (e.g. Home-app yellow coming out green). With no points, hue passes through unchanged.
 */
function makeHueMapper(points) {
  const pts = (Array.isArray(points) ? points : [])
    .filter((p) => p && Number.isFinite(p.homekit) && Number.isFinite(p.device))
    .map((p) => ({ homekit: ((p.homekit % 360) + 360) % 360, device: ((p.device % 360) + 360) % 360 }))
    .sort((a, b) => a.homekit - b.homekit);
  if (pts.length === 0) {
    return { toDevice: (h) => Math.round(h) % 361, toHomeKit: (h) => Math.round(h) % 361 };
  }
  const interp = (h, fromKey, toKey) => {
    const list = [...pts].sort((a, b) => a[fromKey] - b[fromKey]);
    // Extend around the wheel so interpolation wraps 359 -> 0 correctly.
    const ext = [
      { [fromKey]: list[list.length - 1][fromKey] - 360, [toKey]: list[list.length - 1][toKey] - 360 },
      ...list,
      { [fromKey]: list[0][fromKey] + 360, [toKey]: list[0][toKey] + 360 },
    ];
    for (let i = 0; i < ext.length - 1; i++) {
      const a = ext[i];
      const b = ext[i + 1];
      if (h >= a[fromKey] && h <= b[fromKey]) {
        let bTo = b[toKey];
        while (bTo < a[toKey]) bTo += 360; // keep the segment monotonic across the wrap
        const t = b[fromKey] === a[fromKey] ? 0 : (h - a[fromKey]) / (b[fromKey] - a[fromKey]);
        return ((Math.round(a[toKey] + t * (bTo - a[toKey])) % 360) + 360) % 360;
      }
    }
    return Math.round(h);
  };
  return {
    toDevice: (h) => interp(clamp(h, 0, 360) % 360, 'homekit', 'device'),
    toHomeKit: (h) => interp(clamp(h, 0, 360) % 360, 'device', 'homekit'),
  };
}

module.exports = { clamp, pctToRaw, rawToPct, encodeColour, decodeColour, makeTempConverter, makeHueMapper };
