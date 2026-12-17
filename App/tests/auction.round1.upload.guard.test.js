'use strict';

const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.mock('../src/db/prisma', () => ({
  prisma: {
    r_user: {
      findUnique: jest.fn(),
    },
    r_role: {
      findUnique: jest.fn(),
    },
    r_module: {
      findFirst: jest.fn(),
    },
    r_invitation: {
      count: jest.fn(),
    },
    r_auction: {
      findMany: jest.fn(),
    },
    r_access: {
      count: jest.fn(),
      findFirst: jest.fn(),
    },
  },
}));

const { createApp } = require('../src/app');
const { prisma } = require('../src/db/prisma');

const app = createApp();

function buildToken(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      sub: '10',
      login: 'qa.user',
      companyId: '100',
      roleId: '2',
      roleName: 'buyer',
      isAdmin: false,
      tokenVersion: 0,
      iat: now,
      exp: now + 3600,
      ...overrides,
    },
    process.env.JWT_SECRET
  );
}

describe('Round1 upload guard', () => {
  beforeEach(() => {
    prisma.r_user.findUnique.mockResolvedValue({ is_active: true, additional: { token_version: 0 } });
    prisma.r_role.findUnique.mockResolvedValue({ role: 'staff' });
    prisma.r_invitation.count.mockResolvedValue(1);
    prisma.r_auction.findMany.mockResolvedValue([]);
    prisma.r_module.findFirst.mockResolvedValue({ id_module: 1n, is_admin: false });
    prisma.r_access.count.mockResolvedValue(1);
    prisma.r_access.findFirst.mockResolvedValue({ is_insert: true, is_update: true, is_delete: true });
  });

  it('rejects non-admin company spoofing before processing file', async () => {
    const token = buildToken({ companyId: '100', isAdmin: false });

    const res = await request(app)
      .post('/api/r_auction/round1/upload')
      .set('Authorization', `Bearer ${token}`)
      .field('id_event', '1')
      .field('id_company', '200');

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ ok: false, error: 'COMPANY_MISMATCH' });
  });

  it('rejects non-admin when token has no company claim', async () => {
    const token = buildToken({ companyId: undefined, isAdmin: false });

    const res = await request(app)
      .post('/api/r_auction/round1/upload')
      .set('Authorization', `Bearer ${token}`)
      .field('id_event', '1')
      .field('id_company', '100');

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ ok: false, error: 'INVALID_COMPANY_IN_TOKEN' });
  });

  it('rejects non-buyer access to buyer offer data', async () => {
    const token = buildToken({ roleName: 'staff' });

    const res = await request(app)
      .get('/api/r_buyer_offer')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ ok: false, error: 'FORBIDDEN_BUYER_ONLY' });
  });

  it('does not expose another buyer sealed offer in buyer offer data', async () => {
    const event = {
      id_event: 1n,
      is_active: true,
      start_at: null,
      end_at: null,
    };
    const asset = {
      id_asset: 50n,
      tp_asset: 'VEHICLE',
      uin: 'QA-SEALED-001',
      starting_bid: 100,
      additional: null,
    };

    prisma.r_auction.findMany.mockResolvedValue([
      {
        id_auction: 101n,
        id_asset: 50n,
        id_event: event.id_event,
        tp_auction: 'SEALED_BID',
        r_asset: asset,
        r_event: event,
        r_bid: [{ id_user: 99n, value: 9876543 }],
      },
      {
        id_auction: 102n,
        id_asset: 51n,
        id_event: event.id_event,
        tp_auction: 'LIVE_AUCTION',
        r_asset: { ...asset, id_asset: 51n, uin: 'QA-LIVE-001' },
        r_event: event,
        r_bid: [
          { id_user: 99n, value: 8765432 },
          { id_user: 10n, value: 1234 },
        ],
      },
    ]);

    const res = await request(app)
      .get('/api/r_buyer_offer')
      .set('Authorization', `Bearer ${buildToken({ roleName: 'Buyer' })}`);

    expect(res.status).toBe(200);
    const sealedOffer = res.body.data.find((row) => row.tp_auction === 'SEALED_BID');
    const liveOffer = res.body.data.find((row) => row.tp_auction === 'LIVE_AUCTION');

    expect(sealedOffer).toMatchObject({
      current_offer: null,
      my_offer: 0,
      already_bid: false,
    });
    expect(JSON.stringify(sealedOffer)).not.toContain('9876543');
    expect(liveOffer).toMatchObject({
      current_offer: 8765432,
      my_offer: 1234,
      already_bid: true,
    });
  });

  it('rejects non-buyer offer uploads before parsing the file', async () => {
    const token = buildToken({ roleName: 'staff' });

    const res = await request(app)
      .post('/api/r_buyer_offer/round1/upload')
      .set('Authorization', `Bearer ${token}`)
      .field('id_event', '1');

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ ok: false, error: 'FORBIDDEN_BUYER_ONLY' });
  });

  it('allows admin to upload on behalf of another company (continues to next validations)', async () => {
    const token = buildToken({ isAdmin: true, companyId: undefined });

    const res = await request(app)
      .post('/api/r_auction/round1/upload')
      .set('Authorization', `Bearer ${token}`)
      .field('id_event', '1')
      .field('id_company', '200');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: 'FILE_REQUIRED' });
  });
});
