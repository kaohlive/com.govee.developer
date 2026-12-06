'use strict';

// Decides which commands a light gets when Homey changes one or more of its
// light capabilities at once (a mood, a Flow card, the device tile).
//
// Follows Athom's light guidelines
// (https://apps.developer.homey.app/the-basics/devices/best-practices/lights):
//  - only `onoff` and `dim` may change the on/off state; colour, temperature
//    and light_mode must not turn the light on;
//  - `onoff` is leading when it conflicts with `dim`;
//  - colour and temperature are handled together, so a set that carries both
//    (a mood stores hue, saturation, temperature and light_mode) results in
//    one colour command instead of two that race each other.
//
// A Govee light switches itself on when it receives a colour command, so a
// colour change for a light that is off is not sent but kept as `pendingColor`
// and applied the next time the light turns on.

const LIGHT_CAPABILITIES = ['onoff', 'dim', 'light_hue', 'light_saturation', 'light_temperature', 'light_mode'];

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function pick(...values) {
  return values.find(isNumber);
}

/**
 * Which colour command the changed capabilities ask for, if any.
 * @returns {{mode: 'color', hue: number, saturation: number}|{mode: 'temperature', temperature: number}|null}
 */
function colorIntent(changes, state) {
  const hueOrSaturationChanged = isNumber(changes.light_hue) || isNumber(changes.light_saturation);
  const temperatureChanged = isNumber(changes.light_temperature);

  let mode = null;
  if (changes.light_mode === 'temperature' || changes.light_mode === 'color') {
    // light_mode decides which of the values in the set count
    mode = changes.light_mode;
  } else if (temperatureChanged) {
    // Both changed without a mode: temperature wins, as in Athom's ZigBeeLightDevice
    mode = 'temperature';
  } else if (hueOrSaturationChanged) {
    mode = 'color';
  }

  if (mode === 'temperature') {
    const temperature = pick(changes.light_temperature, state.light_temperature);
    return temperature === undefined ? null : { mode, temperature };
  }
  if (mode === 'color') {
    return {
      mode,
      hue: pick(changes.light_hue, state.light_hue, 0),
      saturation: pick(changes.light_saturation, state.light_saturation, 1),
    };
  }
  return null;
}

function colorCommand(intent) {
  return intent.mode === 'temperature'
    ? { type: 'temperature', temperature: intent.temperature }
    : { type: 'color', hue: intent.hue, saturation: intent.saturation };
}

/**
 * @param {object} changes The capability values Homey is setting, keyed by capability id.
 * @param {object} state The current capability values, keyed by capability id.
 * @param {object|null} pendingColor A colour intent that was deferred while the light was off.
 * @returns {{commands: object[], onoff: boolean, lightMode: string|null, pendingColor: object|null}}
 *   `commands` in the order to send them; `onoff` the resulting power state;
 *   `lightMode` the mode to show, or null when it does not change.
 */
function planLightCommands(changes, state, pendingColor = null) {
  const commands = [];
  const wasOn = state.onoff === true;
  const dimChanged = isNumber(changes.dim);

  // Resulting power state: an explicit onoff is leading, otherwise dim decides.
  let on = wasOn;
  if (typeof changes.onoff === 'boolean') {
    on = changes.onoff;
  } else if (dimChanged) {
    on = changes.dim > 0;
  }

  const intent = colorIntent(changes, state);
  const lightMode = intent ? intent.mode : null;

  if (!on) {
    // Send "off" when it was asked for, even if we think the light is already off.
    if (changes.onoff === false || (dimChanged && wasOn)) {
      commands.push({ type: 'power', on: false });
    }
    return { commands, onoff: false, lightMode, pendingColor: intent || pendingColor };
  }

  const turningOn = !wasOn || changes.onoff === true;
  if (turningOn) {
    commands.push({ type: 'power', on: true });
  }
  if (dimChanged && changes.dim > 0) {
    commands.push({ type: 'brightness', dim: changes.dim });
  }
  // A colour set now wins over one that was deferred while the light was off.
  const color = intent || (turningOn ? pendingColor : null);
  if (color) {
    commands.push(colorCommand(color));
  }
  // Once the light is on a deferred colour is either applied above or stale
  // (the light was switched on outside Homey), so it never survives.
  return { commands, onoff: true, lightMode: color ? color.mode : null, pendingColor: null };
}

// Homey calls the combined listener only after its debounce, and the commands
// then go out with pauses, so a scene started by a Flow that reacts to the
// same mood reaches the light first and would be overwritten by the mood's
// colour. The scene was asked for later, so it must win.
const SCENE_MARGIN_MS = 1000;

/**
 * Whether a scene request makes a colour or temperature command obsolete.
 * @param {number|undefined} sceneRequestedAt When a scene was last requested for this light (ms).
 * @param {number} listenerStartedAt When the combined light listener started (ms).
 * @param {number} debounceMs The debounce of that listener.
 * @returns {boolean} true when the scene was requested together with or after the capability change.
 */
function sceneOverridesColor(sceneRequestedAt, listenerStartedAt, debounceMs) {
  if (typeof sceneRequestedAt !== 'number') return false;
  // The capability change was requested about one debounce before the listener
  // started; the margin covers a mood whose values arrive spread out.
  return sceneRequestedAt >= listenerStartedAt - debounceMs - SCENE_MARGIN_MS;
}

module.exports = {
  LIGHT_CAPABILITIES,
  planLightCommands,
  sceneOverridesColor,
};
