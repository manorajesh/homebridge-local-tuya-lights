# homebridge-local-tuya-lights

[![npm](https://img.shields.io/npm/v/homebridge-local-tuya-lights)](https://www.npmjs.com/package/homebridge-local-tuya-lights)

Homebridge plugin for Tuya RGB+CCT lights that works entirely on your LAN, with no Tuya cloud account or developer subscription at runtime.

- On/off, brightness, color and white temperature, with correct HomeKit ↔ Tuya conversions
- Adaptive Lighting
- Instant updates when a light changes elsewhere (wall switch, Tuya app), plus auto-reconnect
- Groups stay in sync: every command is checked against what the light reports and sent again if it didn't take. A light that is briefly unreachable gets the newest setting when it returns (within a minute)
- One brightness across white and color, so a group doesn't turn uneven when it changes color

## Requirements

- A Tuya light using the v2 light data points (20 on, 21 mode, 22 brightness, 23 color temp, 24 color). Most current Tuya RGB+CCT bulbs and downlights qualify; others can be mapped with `dps`.
- Each light's **device ID**, **local key** and **IP address**.
  - Get the ID and key once with [tinytuya](https://github.com/jasonacox/tinytuya) (`python -m tinytuya wizard`) or the Tuya Device Sharing SDK QR login.
  - Give each light a DHCP reservation so its IP doesn't change.

A light's local key changes if it is re-paired in the Tuya app.

## Install

From your Homebridge storage folder (usually `~/.homebridge`):

```sh
npm install github:manorajesh/homebridge-local-tuya-lights
```

Then restart Homebridge.

## Configuration

```json
{
  "platform": "LocalTuyaLights",
  "minKelvin": 2700,
  "maxKelvin": 6500,
  "devices": [
    { "name": "Kitchen", "id": "<device id>", "key": "<local key>", "ip": "192.168.1.50", "version": "3.3" }
  ]
}
```

| Option | Default | Description |
|---|---|---|
| `minKelvin` / `maxKelvin` | 2700 / 6500 | The light's white range. Can be set per device. |
| `supportsColor` | `true` | Exposes Hue/Saturation controls. Set to `false` for lights without color. Can be set globally or per device. |
| `supportsColorTemperature` | `true` | Exposes color-temperature control. Set to `false` for lights without tunable white. Can be set globally or per device. |
| `adaptiveLighting` | `true` | Enable Adaptive Lighting. Can be set per device. |
| `hueCalibration` | none | `[{ "homekit": 60, "device": 45 }, …]` if a color doesn't match the Home app's color wheel. |
| `devices[].version` | `3.3` | Tuya protocol version (3.1, 3.3, 3.4, 3.5). |
| `devices[].port` | `6668` | TCP port. |
| `devices[].dps` | v2 layout | Override data point numbers: `{ "on": "1", "bright": "3", … }`. |
| `devices[].manufacturer` / `model` | `Tuya` / `RGB+CCT Light` | Shown in the Home app. |

## "No Response"

A light shows "No Response" after it has been unreachable for 30 seconds. Shorter dropouts are hidden. If it happens often, check that nothing cuts power to the light (use the Home app instead of the wall switch), that its IP address is reserved, and that it has good 2.4 GHz Wi-Fi signal.

## Migrating from homebridge-tuya-platform

Accessories use the same IDs as `homebridge-tuya-platform`, so rooms and scenes can carry over. With Homebridge stopped, change `"plugin"` to `homebridge-local-tuya-lights` and `"platform"` to `LocalTuyaLights` for those lights in `accessories/cachedAccessories`. Then swap the config and start Homebridge.

## Keeping lights off the cloud (optional)

The plugin never contacts Tuya, but the lights still try to. To stop that, block the lights' IPs from the internet on your router. Local control keeps working.

## Releasing

`npm version patch && git push --follow-tags`, then publish a GitHub release for the new tag. The workflow tests and publishes to npm.

## License

MIT. Not affiliated with Tuya.
