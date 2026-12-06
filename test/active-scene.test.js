'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SharedDevice } = require('../api/govee-shared-device');

function fakeDevice(type, values) {
  const writes = [];
  return {
    goveedevicetype: type,
    values,
    writes,
    log: () => {},
    hasCapability: (id) => id in values,
    getCapabilityValue: (id) => values[id],
    setCapabilityValue: async (id, value) => { values[id] = value; writes.push(id); },
  };
}

test('setActiveScene: choosing a DIY scene clears the light scene that was active', () => {
  const device = fakeDevice('localdevice', { 'lightScenes.localdevice': 18, 'lightDiyScenes.localdevice': null });
  new SharedDevice().setActiveScene(device, 'lightDiyScenes', 0);
  assert.deepEqual(device.values, { 'lightScenes.localdevice': null, 'lightDiyScenes.localdevice': 0 });
});

test('setActiveScene: choosing a light scene clears DIY and nightlight scenes', () => {
  const device = fakeDevice('light', { 'lightScenes.light': null, 'lightDiyScenes.light': 2, 'nightlightScenes.light': 1 });
  new SharedDevice().setActiveScene(device, 'lightScenes', 5);
  assert.deepEqual(device.values, { 'lightScenes.light': 5, 'lightDiyScenes.light': null, 'nightlightScenes.light': null });
});

test('setActiveScene: a plain colour (null) clears every scene kind', () => {
  const device = fakeDevice('light', { 'lightScenes.light': 5, 'lightDiyScenes.light': null });
  new SharedDevice().setActiveScene(device, null);
  assert.deepEqual(device.values, { 'lightScenes.light': null, 'lightDiyScenes.light': null });
});

test('setActiveScene: only touches capabilities the device has, and only when the value changes', () => {
  const device = fakeDevice('light', { 'lightScenes.light': 5 });
  new SharedDevice().setActiveScene(device, 'lightScenes', 5);
  assert.deepEqual(device.writes, []);
  new SharedDevice().setActiveScene(device, 'lightDiyScenes', 1);
  assert.deepEqual(device.values, { 'lightScenes.light': null });
});
