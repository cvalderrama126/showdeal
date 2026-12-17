'use strict';

const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { authenticator } = require('otplib');

jest.mock('../src/db/prisma', () => ({
  prisma: { r_user: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() } },
}));
jest.mock('../src/utils/redis.client', () => ({ setIfNotExistsWithTTL: jest.fn(async () => true) }));
jest.mock('../src/utils/audit.service', () => ({ audit: jest.fn() }));

const { prisma } = require('../src/db/prisma');
const { createApp } = require('../src/app');
const { login, otpSetup } = require('../src/auth/auth.service');
const { requireAuth } = require('../src/auth/auth.middleware');

const previousSecret = process.env.JWT_SECRET;
const previousChallenge = process.env.JWT_CHALLENGE_SECRET;
const previousEnvironment = process.env.NODE_ENV;
const previousEncryptionKey = process.env.OTP_ENCRYPTION_KEY;
const TEST_SECRET = 'aB3$cD4%eF5&gH6*iJ7(kL8)mN9-oP0_qR1+';
let user;
let passwordHash;
const app = createApp();

function token(claims = {}) {
  return jwt.sign({ sub: '1', tokenVersion: user.additional.token_version || 0, ...claims }, TEST_SECRET, { expiresIn: '1h' });
}
function authCookie(response) {
  const cookie = response.headers['set-cookie'].find((value) => value.startsWith('sd_auth='));
  expect(cookie).toBeDefined();
  return cookie.split(';')[0];
}
async function getState(cookie) {
  return request(app).get('/auth/onboarding').set('Cookie', cookie);
}

beforeAll(async () => { passwordHash = await bcrypt.hash('Initial-Password-123!', 4); });
beforeEach(() => {
  process.env.JWT_SECRET = TEST_SECRET;
  process.env.JWT_CHALLENGE_SECRET = TEST_SECRET;
  user = {
    id_user: 1n, user_1: 'otp.test', name: 'OTP Test', id_company: 10n, id_role: 2n,
    is_active: true, additional: { first_login: true, otp: { required: true, enabled: false } },
    authentication: [{ type: 'password', password: passwordHash, created: '2026-01-01', expired: null }],
    r_role: { role: 'Buyer', additional: {} },
  };
  prisma.r_user.findFirst.mockImplementation(async () => structuredClone(user));
  prisma.r_user.findUnique.mockImplementation(async () => structuredClone(user));
  prisma.r_user.update.mockImplementation(async ({ data }) => {
    user = { ...user, ...structuredClone(data) };
    return structuredClone(user);
  });
  prisma.r_user.updateMany.mockImplementation(async ({ where, data }) => {
    if (JSON.stringify(where.additional.equals) !== JSON.stringify(user.additional)) return { count: 0 };
    user = { ...user, ...structuredClone(data) };
    return { count: 1 };
  });
});
afterAll(() => {
  process.env.JWT_SECRET = previousSecret;
  process.env.JWT_CHALLENGE_SECRET = previousChallenge;
});
afterEach(() => {
  process.env.NODE_ENV = previousEnvironment;
  if (previousEncryptionKey === undefined) delete process.env.OTP_ENCRYPTION_KEY;
  else process.env.OTP_ENCRYPTION_KEY = previousEncryptionKey;
});

describe('mandatory OTP onboarding', () => {
  test('production enrollment requires CSRF and renews an HttpOnly Secure session without exposing the JWT', async () => {
    process.env.NODE_ENV = 'production';
    process.env.OTP_ENCRYPTION_KEY = 'f2b62ed6583e75a8c9846fa2e0d5323c41e51a3f6f20a978491475b99d04b1c7';
    const loginResponse = await request(app).post('/auth/login').send({ user: user.user_1, password: 'Initial-Password-123!' });
    const session = authCookie(loginResponse);
    const csrf = await request(app).get('/auth/csrf-token');
    const csrfCookie = csrf.headers['set-cookie'][0].split(';')[0];
    const cookies = [session, csrfCookie];
    const denied = await request(app).post('/auth/otp/setup').set('Cookie', cookies).send({});
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('CSRF_TOKEN_INVALID');
    const setup = await request(app).post('/auth/otp/setup').set('Cookie', cookies)
      .set('X-CSRF-Token', csrf.body.csrfToken).send({});
    expect(setup.status).toBe(200);
    expect(user.additional.otp.secret).toMatch(/^enc:v1:/);
    const enabled = await request(app).post('/auth/otp/enable').set('Cookie', cookies)
      .set('X-CSRF-Token', csrf.body.csrfToken).send({ otp: authenticator.generate(setup.body.secret) });
    expect(enabled.status).toBe(200);
    expect(enabled.body.token).toBeUndefined();
    expect(enabled.headers['set-cookie'].join(';')).toMatch(/HttpOnly; Secure; SameSite=Strict/);
    expect((await getState(authCookie(enabled))).body.otpSetupRequired).toBe(false);
  });

  test('password login issues an OTP-setup-only session', async () => {
    const result = await login({ user: user.user_1, password: 'Initial-Password-123!' });
    expect(result.data.otpSetupRequired).toBe(true);
    expect(jwt.verify(result.data.token, TEST_SECRET).stage).toBe('OTP_SETUP_REQUIRED');
  });

  test.each([
    ['GET', '/api/r_buyer_offer', '/api', '/r_buyer_offer'],
    ['POST', '/auth/password/setup-first-login', '/auth', '/password/setup-first-login'],
    ['POST', '/auth/otp/disable/1', '/auth', '/otp/disable/1'],
    ['GET', '/auth/permissions', '/auth', '/permissions'],
  ])('blocks %s %s even with a legacy full token', async (method, originalUrl, baseUrl, path) => {
    const req = { headers: { authorization: `Bearer ${token()}` }, method, originalUrl, baseUrl, path };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await requireAuth(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].error).toBe('OTP_SETUP_REQUIRED');
  });

  test('setup reuses the pending secret and preserves the required policy', async () => {
    const first = await otpSetup({ id_user: 1n });
    const second = await otpSetup({ id_user: 1n });
    expect(second.data.secret).toBe(first.data.secret);
    expect(second.data.otpauth_url).toBe(first.data.otpauth_url);
    expect(user.additional.otp.required).toBe(true);
  });

  test('two simultaneous setups return the same winning key', async () => {
    const [first, second] = await Promise.all([otpSetup({ id_user: 1n }), otpSetup({ id_user: 1n })]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.data.secret).toBe(second.data.secret);
  });

  test('a stale setup cannot overwrite a concurrent enrollment or its token version', async () => {
    const original = prisma.r_user.updateMany.getMockImplementation();
    prisma.r_user.updateMany.mockImplementationOnce(async (query) => {
      user.additional = { ...query.data.additional, token_version: 9, otp: { ...query.data.additional.otp, enabled: true } };
      return original(query);
    });
    const result = await otpSetup({ id_user: 1n });
    expect(result.error).toBe('OTP_ALREADY_ENABLED');
    expect(user.additional.otp.enabled).toBe(true);
    expect(user.additional.token_version).toBe(9);
  });

  test('a challenge JWT is never accepted as a full session even when signing keys coincide', async () => {
    user.additional.first_login = false;
    user.additional.otp = { enabled: true, required: true, secret: 'existing-key' };
    const response = await request(app).get('/auth/onboarding')
      .set('Cookie', `sd_auth=${token({ stage: 'OTP_REQUIRED' })}`);
    expect(response.status).toBe(401);
    expect(response.body.error).toBe('Invalid token stage');
  });

  test('a regular user cannot reset their enrolled authenticator through require', async () => {
    user.additional.first_login = false;
    user.additional.otp = { enabled: true, required: true, secret: 'existing-key' };
    const response = await request(app).post('/auth/otp/require/1')
      .set('Cookie', `sd_auth=${token()}`).send({});
    expect(response.status).toBe(403);
    expect(user.additional.otp.enabled).toBe(true);
  });

  test('CSRF refresh in another tab preserves the existing valid cookie token', async () => {
    const first = await request(app).get('/auth/csrf-token');
    const cookie = first.headers['set-cookie'][0].split(';')[0];
    const second = await request(app).get('/auth/csrf-token').set('Cookie', cookie);
    expect(second.body.csrfToken).toBe(first.body.csrfToken);
  });

  test('a password-era challenge is rejected after its token version is revoked', async () => {
    await otpSetup({ id_user: 1n });
    user.additional.first_login = false;
    user.additional.otp.enabled = true;
    const challenge = await login({ user: user.user_1, password: 'Initial-Password-123!' });
    user.additional.token_version = 1;
    const response = await request(app).post('/auth/otp/verify').send({ challengeToken: challenge.data.challengeToken, otp: '012345' });
    expect(response.status).toBe(401);
    expect(response.body.error).toBe('OTP_CHALLENGE_REVOKED');
  });

  test('reopening setup never disables or discloses an already enabled authenticator', async () => {
    await otpSetup({ id_user: 1n });
    user.additional.otp.enabled = true;
    const result = await otpSetup({ id_user: 1n });
    expect(result).toMatchObject({ ok: false, status: 409, error: 'OTP_ALREADY_ENABLED' });
    expect(user.additional.otp.enabled).toBe(true);
    expect(result.data?.secret).toBeUndefined();
  });

  test('a limited session never becomes full merely because another session enabled OTP', async () => {
    const pendingToken = token({ stage: 'OTP_SETUP_REQUIRED' });
    user.additional.otp = { enabled: true, required: true, secret: 'stored-secret' };
    const req = { headers: { authorization: `Bearer ${pendingToken}` }, method: 'GET', baseUrl: '/api', path: '/r_buyer_offer' };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await requireAuth(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('a regular user cannot disable their mandatory OTP after enrolling', async () => {
    user.additional.first_login = false;
    user.additional.otp = { required: true, enabled: true, secret: 'stored-secret' };
    const response = await request(app).post('/auth/otp/disable/1')
      .set('Cookie', `sd_auth=${token()}`).send({});
    expect(response.status).toBe(403);
    expect(user.additional.otp.enabled).toBe(true);
  });

  test('requires the pending first-login OTP even when the optional OTP flag was absent', async () => {
    user.additional.otp = {};
    const response = await request(app).get('/auth/permissions').set('Cookie', `sd_auth=${token()}`);
    expect(response.status).toBe(403);
    expect(response.body.error).toBe('OTP_SETUP_REQUIRED');
  });

  test('registers the displayed code after reload, renews session, changes password and requires OTP on the next login', async () => {
    const session = await request(app).post('/auth/login').send({ user: user.user_1, password: 'Initial-Password-123!' });
    let cookie = authCookie(session);
    expect((await getState(cookie)).body.otpSetupRequired).toBe(true);
    const first = await request(app).post('/auth/otp/setup').set('Cookie', cookie).send({});
    const reloaded = await request(app).post('/auth/otp/setup').set('Cookie', cookie).send({});
    expect(reloaded.body.secret).toBe(first.body.secret);
    const qr = await request(app).get('/auth/otp/qrcode').set('Cookie', cookie);
    expect(qr.status).toBe(200);
    expect(qr.headers['content-type']).toContain('image/png');
    const invalid = await request(app).post('/auth/otp/enable').set('Cookie', cookie).send({ otp: 'xxxxxx' });
    expect(invalid.status).toBe(400);
    expect(user.additional.otp.enabled).toBe(false);
    const validCode = authenticator.generate(first.body.secret);
    const wrongCode = String((Number(validCode) + 1) % 1000000).padStart(6, '0');
    const rejected = await request(app).post('/auth/otp/enable').set('Cookie', cookie).send({ otp: wrongCode });
    expect(rejected.status).toBe(401);
    expect(user.additional.otp.enabled).toBe(false);
    const enabled = await request(app).post('/auth/otp/enable').set('Cookie', cookie).send({ otp: authenticator.generate(first.body.secret) });
    expect(enabled.status).toBe(200);
    expect(enabled.body.enabled).toBe(true);
    expect(enabled.body.token).toBeUndefined();
    const oldCookie = cookie;
    cookie = authCookie(enabled);
    expect((await getState(cookie)).body).toMatchObject({ otpSetupRequired: false, requirePasswordChange: true });
    expect((await getState(oldCookie)).status).toBe(401);
    const changed = await request(app).post('/auth/password/setup-first-login').set('Cookie', cookie).send({ newPassword: 'Changed-Password-456!' });
    expect(changed.status).toBe(200);
    cookie = authCookie(changed);
    expect((await getState(cookie)).body).toMatchObject({ otpSetupRequired: false, requirePasswordChange: false });
    const nextLogin = await request(app).post('/auth/login').send({ user: user.user_1, password: 'Changed-Password-456!' });
    expect(nextLogin.body.requireOtp).toBe(true);
    expect(nextLogin.headers['set-cookie'].some((value) => /^sd_auth=[^;]/.test(value))).toBe(false);
    const challengeCookie = nextLogin.headers['set-cookie'].find((value) => /^sd_otp_challenge=[^;]/.test(value)).split(';')[0];
    const verified = await request(app).post('/auth/otp/verify').set('Cookie', challengeCookie)
      .send({ otp: authenticator.generate(first.body.secret) });
    expect(verified.body.error).toBeUndefined();
    expect(verified.status).toBe(200);
    expect((await getState(authCookie(verified))).body.otpSetupRequired).toBe(false);
  });
});
