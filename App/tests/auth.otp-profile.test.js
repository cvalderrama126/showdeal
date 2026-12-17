'use strict';

const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.mock('../src/db/prisma', () => ({
  prisma: {
    r_user: {
      findUnique: jest.fn(),
    },
  },
}));

jest.mock('../src/auth/auth.service', () => ({
  login: jest.fn(),
  verifyOtp: jest.fn(),
  otpSetup: jest.fn(),
  otpEnable: jest.fn(),
  otpDisable: jest.fn(),
  otpRequire: jest.fn(),
  changePassword: jest.fn(),
  changePasswordForced: jest.fn(),
}));

jest.mock('../src/utils/audit.service', () => ({
  audit: jest.fn(),
}));

const { createApp } = require('../src/app');
const { prisma } = require('../src/db/prisma');
const authService = require('../src/auth/auth.service');

const app = createApp();
const originalNodeEnv = process.env.NODE_ENV;

function makeToken() {
  return jwt.sign(
    { sub: '1', tokenVersion: 0 },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  );
}

afterEach(() => {
  process.env.NODE_ENV = originalNodeEnv;
  jest.clearAllMocks();
});

describe('authentication profile minimization', () => {
  it('returns only the current user display fields and disables caching', async () => {
    prisma.r_user.findUnique
      .mockResolvedValueOnce({ is_active: true, additional: { token_version: 0 } })
      .mockResolvedValueOnce({
        user_1: 'buyer.user',
        name: 'Buyer User',
        r_role: { role: 'Buyer' },
        id_user: 1n,
        id_company: 42n,
        additional: { email: 'buyer@example.test' },
        is_active: true,
      });

    const response = await request(app)
      .get('/auth/me')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      ok: true,
      user: {
        user: 'buyer.user',
        name: 'Buyer User',
        roleName: 'Buyer',
      },
    });
  });

  it('sets an HttpOnly challenge cookie without returning the challenge token in production', async () => {
    process.env.NODE_ENV = 'production';
    authService.login.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        requireOtp: true,
        challengeToken: 'challenge-secret',
        user: { id_user: 1n, user: 'buyer.user', name: 'Buyer User' },
      },
    });

    const response = await request(app)
      .post('/auth/login')
      .send({ user: 'buyer.user', password: 'password' });

    expect(response.status).toBe(200);
    expect(response.body.challengeToken).toBeUndefined();
    expect(response.body.user.id_user).toBeUndefined();
    expect(response.headers['set-cookie'].join(';')).toMatch(
      /sd_otp_challenge=challenge-secret;.*Path=\/auth\/otp;.*HttpOnly; Secure; SameSite=Strict/i,
    );
  });

  it('verifies OTP from the HttpOnly challenge cookie with CSRF validation', async () => {
    process.env.NODE_ENV = 'production';
    authService.verifyOtp.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        token: 'session-secret',
        firstLogin: false,
        user: { id_user: 1n, user: 'buyer.user', name: 'Buyer User' },
      },
    });

    const response = await request(app)
      .post('/auth/otp/verify')
      .set('Cookie', ['sd_otp_challenge=challenge-secret', 'sd_csrf=csrf-secret'])
      .set('X-CSRF-Token', 'csrf-secret')
      .send({ otp: '123456' });

    expect(response.status).toBe(200);
    expect(authService.verifyOtp).toHaveBeenCalledWith({
      challengeToken: 'challenge-secret',
      otp: '123456',
    });
    expect(response.body.user.id_user).toBeUndefined();
    expect(response.headers['set-cookie'].join(';')).toMatch(/sd_auth=session-secret/i);
    expect(response.headers['set-cookie'].join(';')).toMatch(/sd_otp_challenge=;/i);
  });

  it('returns only the TOTP secret required by the setup interface', async () => {
    process.env.NODE_ENV = 'production';
    prisma.r_user.findUnique.mockResolvedValueOnce({
      is_active: true,
      additional: { token_version: 0 },
    });
    authService.otpSetup.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        secret: 'totp-secret',
        otpauth_url: 'otpauth://totp/ShowDeal:user?secret=totp-secret',
        issuer: 'ShowDeal',
        label: 'ShowDeal:user',
      },
    });

    const response = await request(app)
      .post('/auth/otp/setup')
      .set('Authorization', `Bearer ${makeToken()}`)
      .set('Cookie', 'sd_csrf=csrf-secret')
      .set('X-CSRF-Token', 'csrf-secret')
      .send({});

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ ok: true, secret: 'totp-secret' });
  });

});
