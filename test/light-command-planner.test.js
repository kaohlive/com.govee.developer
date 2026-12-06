'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { planLightCommands, sceneOverridesColor } = require('../lib/light-command-planner');

test('sceneOverridesColor: a scene from a Flow reacting to the same mood wins', () => {
  const listenerStartedAt = 10000; // mood set its values at ~9700 (300 ms debounce)
  assert.equal(sceneOverridesColor(9750, listenerStartedAt, 300), true);  // Flow card ran right after the mood
  assert.equal(sceneOverridesColor(9650, listenerStartedAt, 300), true);  // or just before our values arrived
  assert.equal(sceneOverridesColor(10400, listenerStartedAt, 300), true); // or while our commands are going out
});

test('sceneOverridesColor: a colour picked well after a scene is still sent', () => {
  assert.equal(sceneOverridesColor(7000, 10000, 300), false); // scene started 3 s earlier
  assert.equal(sceneOverridesColor(undefined, 10000, 300), false);
});

const ON = { onoff: true, dim: 0.5, light_hue: 0.6, light_saturation: 1, light_temperature: 0.2, light_mode: 'color' };
const OFF = { ...ON, onoff: false };

test('mood "warm white": light_mode temperature sends only the temperature, not the stored hue', () => {
  const plan = planLightCommands(
    { onoff: true, dim: 0.8, light_hue: 0.6, light_saturation: 0.1, light_temperature: 0.9, light_mode: 'temperature' },
    OFF
  );
  assert.deepEqual(plan.commands, [
    { type: 'power', on: true },
    { type: 'brightness', dim: 0.8 },
    { type: 'temperature', temperature: 0.9 },
  ]);
  assert.equal(plan.lightMode, 'temperature');
  assert.equal(plan.onoff, true);
});

test('mood with light_mode color sends only the colour', () => {
  const plan = planLightCommands(
    { light_hue: 0.3, light_saturation: 0.7, light_temperature: 0.9, light_mode: 'color' },
    ON
  );
  assert.deepEqual(plan.commands, [{ type: 'color', hue: 0.3, saturation: 0.7 }]);
  assert.equal(plan.lightMode, 'color');
});

test('hue and temperature changed without light_mode: temperature wins, one command', () => {
  const plan = planLightCommands({ light_hue: 0.3, light_temperature: 0.4 }, ON);
  assert.deepEqual(plan.commands, [{ type: 'temperature', temperature: 0.4 }]);
});

test('only hue changed: saturation comes from the current state', () => {
  const plan = planLightCommands({ light_hue: 0.1 }, { ...ON, light_saturation: 0.4 });
  assert.deepEqual(plan.commands, [{ type: 'color', hue: 0.1, saturation: 0.4 }]);
});

test('switching light_mode alone re-sends the stored value of that mode', () => {
  assert.deepEqual(
    planLightCommands({ light_mode: 'temperature' }, ON).commands,
    [{ type: 'temperature', temperature: 0.2 }]
  );
  assert.deepEqual(
    planLightCommands({ light_mode: 'color' }, { ...ON, light_mode: 'temperature' }).commands,
    [{ type: 'color', hue: 0.6, saturation: 1 }]
  );
});

test('temperature while the light is off sends nothing and is kept for the next turn-on', () => {
  const plan = planLightCommands({ light_temperature: 0.79 }, OFF);
  assert.deepEqual(plan.commands, []);
  assert.equal(plan.onoff, false);
  assert.deepEqual(plan.pendingColor, { mode: 'temperature', temperature: 0.79 });
  assert.equal(plan.lightMode, 'temperature');
});

test('turning on applies the deferred colour after the power command', () => {
  const pending = { mode: 'temperature', temperature: 0.79 };
  const plan = planLightCommands({ onoff: true }, OFF, pending);
  assert.deepEqual(plan.commands, [
    { type: 'power', on: true },
    { type: 'temperature', temperature: 0.79 },
  ]);
  assert.equal(plan.pendingColor, null);
  assert.equal(plan.lightMode, 'temperature');
});

test('a colour set together with turning on wins over a deferred one', () => {
  const plan = planLightCommands(
    { onoff: true, light_hue: 0.5, light_saturation: 0.5 },
    OFF,
    { mode: 'temperature', temperature: 0.79 }
  );
  assert.deepEqual(plan.commands, [
    { type: 'power', on: true },
    { type: 'color', hue: 0.5, saturation: 0.5 },
  ]);
  assert.equal(plan.pendingColor, null);
});

test('"off" together with a colour: only off is sent, the colour is deferred', () => {
  const plan = planLightCommands({ onoff: false, light_hue: 0, light_saturation: 1 }, ON);
  assert.deepEqual(plan.commands, [{ type: 'power', on: false }]);
  assert.equal(plan.onoff, false);
  assert.deepEqual(plan.pendingColor, { mode: 'color', hue: 0, saturation: 1 });
});

test('onoff is leading over dim', () => {
  assert.deepEqual(planLightCommands({ onoff: false, dim: 0.8 }, ON).commands, [{ type: 'power', on: false }]);
  // on + dim 0: turn on, but never send brightness 0
  assert.deepEqual(planLightCommands({ onoff: true, dim: 0 }, OFF).commands, [{ type: 'power', on: true }]);
});

test('dim alone: above zero turns an off light on, zero turns an on light off', () => {
  const up = planLightCommands({ dim: 0.3 }, OFF);
  assert.deepEqual(up.commands, [{ type: 'power', on: true }, { type: 'brightness', dim: 0.3 }]);
  assert.equal(up.onoff, true);

  const down = planLightCommands({ dim: 0 }, ON);
  assert.deepEqual(down.commands, [{ type: 'power', on: false }]);
  assert.equal(down.onoff, false);
});

test('dim on a light that is already on sends only the brightness', () => {
  assert.deepEqual(planLightCommands({ dim: 0.3 }, ON).commands, [{ type: 'brightness', dim: 0.3 }]);
});

test('a deferred colour does not survive when the light is already on', () => {
  const plan = planLightCommands({ dim: 0.3 }, ON, { mode: 'color', hue: 0, saturation: 1 });
  assert.deepEqual(plan.commands, [{ type: 'brightness', dim: 0.3 }]);
  assert.equal(plan.pendingColor, null);
});

test('lights without colour: onoff and dim still work with missing state', () => {
  const plan = planLightCommands({ onoff: true, dim: 1 }, { onoff: false, dim: 0.2 });
  assert.deepEqual(plan.commands, [{ type: 'power', on: true }, { type: 'brightness', dim: 1 }]);
  assert.equal(plan.lightMode, null);
});
