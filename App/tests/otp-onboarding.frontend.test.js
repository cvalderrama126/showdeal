'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

async function openOnboarding({ statusError = false } = {}) {
  const elements = new Map();
  const listeners = {};
  const state = { otpSetupRequired: true, requirePasswordChange: true };
  let invalidCode = false;
  function el(id) {
    if (!elements.has(id)) elements.set(id, {
      value: '', style: {}, hidden: false, textContent: '', inert: false, events: {},
      focus: jest.fn(), select: jest.fn(),
      addEventListener(event, fn) { this.events[event] = fn; },
      querySelector(selector) { return el(selector.startsWith('#') ? selector.slice(1) : `${id}-submit`); },
    });
    return elements.get(id);
  }
  const document = {
    title: 'ShowDeal',
    getElementById: el,
    querySelector: el,
    addEventListener(event, fn) { (listeners[event] ||= []).push(fn); },
  };
  const modal = { visible: false, hidePrevented: false };
  function Modal(_element, options) {
    modal.options = options;
    modal.show = () => { modal.visible = true; };
    modal.hide = () => {
      let prevented = false;
      el('firstLoginModal').events['hide.bs.modal']?.({ preventDefault() { prevented = true; } });
      modal.hidePrevented = prevented;
      if (!prevented) modal.visible = false;
    };
    return modal;
  }
  const fetch = jest.fn(async (url, options) => {
    if (url === '/auth/onboarding') {
      return { ok: !statusError, json: async () => statusError ? { ok: false, error: 'NETWORK_ERROR' } : { ok: true, ...state } };
    }
    if (url === '/auth/csrf-token') return { ok: true, json: async () => ({ csrfToken: 'test-csrf' }) };
    if (url === '/auth/otp/setup') return { ok: true, json: async () => ({ ok: true, secret: 'TEST-SETUP-KEY' }) };
    if (url === '/auth/otp/enable') {
      if (invalidCode) return { ok: false, json: async () => ({ ok: false, error: 'Invalid OTP' }) };
      expect(JSON.parse(options.body).otp).toBe('012345');
      state.otpSetupRequired = false;
      return { ok: true, json: async () => ({ ok: true, enabled: true }) };
    }
    if (url === '/auth/password/setup-first-login') {
      state.requirePasswordChange = false;
      return { ok: true, json: async () => ({ ok: true, passwordChanged: true }) };
    }
    throw new Error(`Unexpected request ${url}`);
  });
  const window = {
    location: { search: '', pathname: '/home.html', replace: jest.fn() },
    history: { replaceState: jest.fn() },
    SD_API: { getSession: () => ({ user: { user: 'otp.test' } }) },
    setTimeout,
  };
  const storage = new Map();
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/assets/js/shell.js'), 'utf8'), {
    window, document, bootstrap: { Modal }, fetch, console,
    navigator: { clipboard: { writeText: jest.fn() } },
    alert: jest.fn(),
    sessionStorage: { removeItem: (key) => storage.delete(key), getItem: (key) => storage.get(key) },
  });
  for (const fn of listeners.DOMContentLoaded) fn();
  await new Promise((resolve) => setImmediate(resolve));
  return {
    window, modal, fetch, el, storage,
    setInvalidCode(value) { invalidCode = value; },
    async submit(id) {
      const form = el(id);
      await form.events.submit({ target: form, currentTarget: form, preventDefault() {} });
    },
  };
}

describe('OTP onboarding interface', () => {
  test('restores the mandatory prompt from the server without URL or session storage flags', async () => {
    const screen = await openOnboarding();
    expect(screen.window.SD_ONBOARDING_PENDING).toBe(true);
    expect(screen.modal.visible).toBe(true);
    expect(screen.el('otpSetupSection').style.display).toBe('block');
    expect(screen.el('passwordSection').style.display).toBe('none');
    expect(screen.el('.sd-menu').inert).toBe(true);
    expect(screen.el('appContent').inert).toBe(true);
    expect(screen.storage.size).toBe(0);
  });

  test('blocks dismissal and fails closed when state cannot be loaded', async () => {
    const screen = await openOnboarding({ statusError: true });
    expect(screen.modal.options).toEqual({ backdrop: 'static', keyboard: false });
    screen.modal.hide();
    expect(screen.modal.hidePrevented).toBe(true);
    expect(screen.modal.visible).toBe(true);
    expect(screen.window.SD_ONBOARDING_PENDING).toBe(true);
    expect(screen.el('firstLoginRetry').hidden).toBe(false);
    expect(screen.el('passwordSection').style.display).toBe('none');
  });

  test('invalid OTP leaves registration mandatory and allows another attempt', async () => {
    const screen = await openOnboarding();
    screen.setInvalidCode(true);
    screen.el('otpCode').value = '012345';
    await screen.submit('otpValidationForm');
    expect(screen.window.SD_ONBOARDING_PENDING).toBe(true);
    expect(screen.el('passwordSection').style.display).toBe('none');
    expect(screen.el('firstLoginStatus').textContent).toContain('Código inválido');
    expect(screen.el('otpValidationForm-submit').disabled).toBe(false);
  });

  test('preserves leading zeros, advances to password and releases modules only after server confirmation', async () => {
    const screen = await openOnboarding();
    screen.el('otpCode').value = '012345';
    await screen.submit('otpValidationForm');
    expect(screen.el('passwordSection').style.display).toBe('block');
    expect(screen.window.SD_ONBOARDING_PENDING).toBe(true);
    screen.el('newPassword').value = 'Changed-Password-456!';
    screen.el('confirmPassword').value = 'Changed-Password-456!';
    await screen.submit('firstLoginForm');
    await screen.window.SD_ONBOARDING_READY;
    expect(screen.window.SD_ONBOARDING_PENDING).toBe(false);
    expect(screen.modal.visible).toBe(false);
    expect(screen.el('.sd-menu').inert).toBe(false);
    expect(screen.el('otpSecret').value).toBe('');
  });
});
