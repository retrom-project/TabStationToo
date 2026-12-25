// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KEYBOARD_TO_DS2,
  PAD_INPUT_NAMES,
  STANDARD_BUTTON_TO_DS2,
  sampleStandardGamepad,
} from './input.mjs';

test('standard gamepad mapping is strictly 1:1 with valid DualShock 2 targets', () => {
  assert.equal(STANDARD_BUTTON_TO_DS2.length, 16);
  assert.equal(new Set(STANDARD_BUTTON_TO_DS2).size, 16);
  for (const name of STANDARD_BUTTON_TO_DS2) {
    assert.ok(PAD_INPUT_NAMES.includes(name), `unknown DS2 input ${name}`);
  }
  for (const name of Object.values(KEYBOARD_TO_DS2)) {
    assert.ok(PAD_INPUT_NAMES.includes(name), `unknown keyboard DS2 input ${name}`);
  }
});

test('sampleStandardGamepad handles digital buttons, analog triggers, and stick deadzones', () => {
  const buttons = Array.from({ length: 16 }, () => ({ pressed: false, value: 0 }));
  buttons[0] = { pressed: true, value: 1 };   // Cross
  buttons[6] = { pressed: true, value: 0.6 }; // L2 analog
  buttons[9] = { pressed: true, value: 1 };   // Start
  buttons[12] = { pressed: true, value: 1 };  // Up
  const sampled = sampleStandardGamepad({
    connected: true,
    mapping: 'standard',
    buttons,
    axes: [-0.8, 0.1, 0.5, -0.4],
  });
  assert.equal(sampled.Cross, 1);
  assert.equal(sampled.Circle, 0);
  assert.equal(sampled.Start, 1);
  assert.equal(sampled.Up, 1);
  assert.equal(sampled.L2, 0.6);
  assert.equal(sampled.LLeft, 0.8);
  assert.equal(sampled.LRight, 0);
  assert.equal(sampled.LUp, 0);
  assert.equal(sampled.LDown, 0); // inside 0.15 deadzone
  assert.equal(sampled.RRight, 0.5);
  assert.equal(sampled.RUp, 0.4);
});
