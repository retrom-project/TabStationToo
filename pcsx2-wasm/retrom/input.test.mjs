// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KEYBOARD_TO_DS2,
  PAD_INPUT_NAMES,
  STANDARD_BUTTON_TO_DS2,
  bindInput,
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

test('bindInput releases keys on blur and restores active input on keydown or pointerdown', () => {
  const listeners = new Map();
  const add = (target, type, fn) => {
    const key = `${target}:${type}`;
    listeners.set(key, fn);
  };
  const del = (target, type, fn) => {
    const key = `${target}:${type}`;
    if (listeners.get(key) === fn) {
      listeners.delete(key);
    }
  };

  let rafCb = null;
  let canvasFocused = false;
  const sent = [];
  const canvas = {
    focus() { canvasFocused = true; },
    addEventListener(type, fn) { add('canvas', type, fn); },
    removeEventListener(type, fn) { del('canvas', type, fn); },
  };
  const win = {
    document: {
      hidden: false,
      addEventListener(type, fn) { add('doc', type, fn); },
      removeEventListener(type, fn) { del('doc', type, fn); },
    },
    navigator: { getGamepads: () => [] },
    requestAnimationFrame(cb) { rafCb = cb; return 1; },
    cancelAnimationFrame() { rafCb = null; },
    addEventListener(type, fn) { add('win', type, fn); },
    removeEventListener(type, fn) { del('win', type, fn); },
  };
  const module = {
    ccall(_fn, _ret, _types, [name]) { return PAD_INPUT_NAMES.indexOf(name); },
    _pcsx2web_pad(port, id, value) { sent.push([port, PAD_INPUT_NAMES[id], value]); return 1; },
  };

  const controller = bindInput(module, canvas, win);
  const step = () => { sent.length = 0; rafCb?.(); };

  // Blur drops focus and releases any held key.
  listeners.get('win:keydown')({ code: 'KeyX', preventDefault() {} });
  step();
  assert.deepEqual(sent, [[0, 'Circle', 1]]);

  sent.length = 0;
  listeners.get('win:blur')();
  assert.ok(sent.some(([port, name, val]) => port === 0 && name === 'Circle' && val === 0));

  // Keydown recovers focus even without a separate window focus event.
  listeners.get('win:keydown')({ code: 'KeyZ', preventDefault() {} });
  step();
  assert.deepEqual(sent, [[0, 'Cross', 1]]);

  // Blur then pointerdown also restores focus and focuses the canvas.
  listeners.get('win:blur')();
  listeners.get('canvas:pointerdown')();
  assert.equal(canvasFocused, true);
  listeners.get('win:keydown')({ code: 'Enter', preventDefault() {} });
  step();
  assert.deepEqual(sent, [[0, 'Start', 1]]);

  controller.stop();
  assert.equal(listeners.size, 0);
});
