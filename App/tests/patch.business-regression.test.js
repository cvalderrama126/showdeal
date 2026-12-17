'use strict';

const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.mock('../src/db/prisma', () => ({
  prisma: {
    r_user: { findUnique: jest.fn() },
    r_role: { findUnique: jest.fn() },
    r_module: { findFirst: jest.fn(), findMany: jest.fn() },
    r_access: { count: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
    r_connection: { findMany: jest.fn(), findFirst: jest.fn() },
    r_asset: { findMany: jest.fn(), count: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    r_invitation: { count: jest.fn(), findFirst: jest.fn() },
    r_auction: { findMany: jest.fn(), findUnique: jest.fn() },
    r_bid: { create: jest.fn(), findFirst: jest.fn() },
  },
}));
jest.mock('../src/utils/audit.service', () => ({ audit: jest.fn() }));

const { createApp } = require('../src/app');
const { prisma } = require('../src/db/prisma');
const app = createApp();
const MODULES = ['r_buyer_offer', 'r_buyer_won', 'r_asset', 'r_user', 'r_log'];
const profiles = {
  admin: { sub: '1', roleId: '1', roleName: 'Admin', isAdmin: true },
  buyer: { sub: '10', roleId: '2', roleName: 'Buyer', isAdmin: false },
  seller: { sub: '20', roleId: '3', roleName: 'Seller', isAdmin: false },
  auditor: { sub: '30', roleId: '4', roleName: 'Auditor', isAdmin: false },
};
let assets;
let permissions;
let invitations;

function token(profile, overrides = {}) {
  return jwt.sign({
    companyId: '100', tokenVersion: 3, amr: ['pwd', 'totp'],
    ...profiles[profile], ...overrides,
  }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
}
function withSession(call, profile, overrides) {
  return call.set('Cookie', `sd_auth=${token(profile, overrides)}`);
}
function asset(id, company, overrides = {}) {
  return {
    id_asset: BigInt(id), company,
    is_active: true, uin: `QA-${id}`, tp_asset: 'VEHICLE', status: 'AVAILABLE',
    starting_bid: 100, location_city: 'Bogota', location_address: 'QA',
    additional: { marca: 'Test', modelo: 'Modelo QA', anio: 2026 },
    ...overrides,
  };
}
function filteredAssets(where) {
  return assets.filter((row) => {
    if (where.is_active === true && !row.is_active) return false;
    for (const condition of where.AND || []) {
      if (condition.id_asset?.in && !condition.id_asset.in.includes(row.id_asset)) return false;
      if (typeof condition.id_asset === 'number' && BigInt(condition.id_asset) !== row.id_asset) return false;
    }
    return true;
  });
}
function auction(id, source, tp, eventId, invitedCompanies, bids) {
  return {
    id_auction: BigInt(id), id_asset: source.id_asset, id_event: BigInt(eventId),
    tp_auction: tp, is_active: true, invitedCompanies,
    r_asset: source,
    r_event: { id_event: BigInt(eventId), is_active: true, start_at: null, end_at: null },
    r_bid: bids,
  };
}

beforeEach(() => {
  assets = [asset(101, 100), asset(202, 200), asset(303, 100)];
  permissions = { is_insert: true, is_update: true, is_delete: true };
  invitations = 1;
  prisma.r_user.findUnique.mockImplementation(async ({ where }) => {
    const profile = Object.values(profiles).find((item) => item.sub === String(where.id_user));
    return profile ? {
      id_user: where.id_user, user_1: `qa.${profile.roleName.toLowerCase()}`, name: profile.roleName,
      id_company: 100n, is_active: true, r_role: { role: profile.roleName },
      additional: { first_login: false, token_version: 3, otp: { enabled: true, required: true, secret: 'qa-configured-secret' } },
    } : null;
  });
  prisma.r_role.findUnique.mockImplementation(async ({ where }) => ({
    role: Object.values(profiles).find((item) => item.roleId === String(where.id_role))?.roleName || 'Unknown',
  }));
  prisma.r_module.findMany.mockImplementation(async () => MODULES.map((name, index) => ({
    id_module: BigInt(index + 1), module: name, is_admin: name === 'r_user', _count: { r_access: 1 },
  })));
  prisma.r_module.findFirst.mockResolvedValue({ id_module: 3n, is_admin: false });
  prisma.r_access.count.mockResolvedValue(1);
  prisma.r_access.findFirst.mockImplementation(async () => ({ ...permissions }));
  prisma.r_access.findMany.mockImplementation(async () => MODULES.map((name) => ({
    ...permissions, r_module: { module: name },
  })));
  prisma.r_connection.findMany.mockImplementation(async ({ where }) => assets
    .filter((row) => row.company === Number(where.id_company))
    .map((row) => ({ id_asset: row.id_asset })));
  prisma.r_connection.findFirst.mockImplementation(async ({ where }) => assets.some((row) => (
    row.id_asset === where.id_asset && row.company === Number(where.id_company)
  )) ? { id_connection: 1n } : null);
  prisma.r_asset.findMany.mockImplementation(async ({ where }) => filteredAssets(where));
  prisma.r_asset.count.mockImplementation(async ({ where }) => filteredAssets(where).length);
  prisma.r_asset.findUnique.mockImplementation(async ({ where }) => assets.find((row) => row.id_asset === where.id_asset) || null);
  prisma.r_asset.create.mockImplementation(async ({ data }) => {
    const created = { id_asset: 404n, is_active: true, ...data };
    assets.push(created);
    return created;
  });
  prisma.r_asset.update.mockImplementation(async ({ where, data }) => {
    const current = assets.find((row) => row.id_asset === where.id_asset);
    Object.assign(current, data);
    return current;
  });
  prisma.r_invitation.count.mockImplementation(async () => invitations);
  prisma.r_invitation.findFirst.mockImplementation(async ({ where }) => (
    where.id_event === 301n && where.id_company === 100n ? { id_invitation: 1n } : null
  ));
  prisma.r_auction.findUnique.mockImplementation(async ({ where }) => {
    const selected = where.id_auction === 402n ? assets[2] : where.id_auction === 403n ? assets[1] : null;
    if (!selected) return null;
    return {
      ...auction(where.id_auction, selected, 'LIVE_AUCTION', selected.company === 100 ? 301 : 302, [selected.company], []),
      r_event: {
        id_event: selected.company === 100 ? 301n : 302n,
        is_active: true, start_at: new Date(Date.now() - 60000), end_at: new Date(Date.now() + 3600000),
      },
    };
  });
  prisma.r_bid.findFirst.mockResolvedValue(null);
  prisma.r_bid.create.mockImplementation(async ({ data }) => ({ id_bid: 801n, ...data }));
  prisma.r_auction.findMany.mockImplementation(async ({ where }) => {
    const all = [
      auction(401, assets[0], 'SEALED_BID', 301, [100], [{ id_user: 99n, value: 7654321.99 }, { id_user: 10n, value: 1000 }]),
      auction(402, assets[2], 'LIVE_AUCTION', 301, [100], [{ id_user: 99n, value: 9900 }, { id_user: 10n, value: 1100 }]),
      auction(403, assets[1], 'LIVE_AUCTION', 302, [200], [{ id_user: 99n, value: 8800 }]),
    ];
    const invitationCompany = where.r_event?.is?.r_invitation?.some?.id_company;
    const connectionCompany = where.r_asset?.is?.r_connection?.some?.id_company;
    return all.filter((row) => (
      (invitationCompany === undefined || row.invitedCompanies.includes(Number(invitationCompany))) &&
      (connectionCompany === undefined || row.r_asset.company === Number(connectionCompany))
    ));
  });
});

describe('configured sessions retain ordinary business access', () => {
  test('configured admin keeps full menu permissions', async () => {
    const res = await withSession(request(app).get(`/auth/permissions?modules=${MODULES.join(',')}`), 'admin');
    expect(res.status).toBe(200);
    expect(res.body.isAdmin).toBe(true);
    expect(res.body.isBuyer).toBe(false);
    for (const name of MODULES) expect(res.body.data[name]).toEqual({
      configured: true, read: true, create: true, update: true, delete: true,
    });
  });

  test('configured buyer keeps buyer menu and cannot gain admin or asset menus', async () => {
    const res = await withSession(request(app).get(`/auth/permissions?modules=${MODULES.join(',')}`), 'buyer');
    expect(res.status).toBe(200);
    expect(res.body.isBuyer).toBe(true);
    expect(res.body.data.r_buyer_offer.read).toBe(true);
    expect(res.body.data.r_buyer_won.read).toBe(true);
    expect(res.body.data.r_user.read).toBe(false);
    expect(res.body.data.r_asset.read).toBe(false);
    expect(res.body.data.r_log.read).toBe(false);
  });

  test('configured auditor retains log-only read menu', async () => {
    const res = await withSession(request(app).get(`/auth/permissions?modules=${MODULES.join(',')}`), 'auditor');
    expect(res.status).toBe(200);
    expect(res.body.data.r_log).toEqual({ configured: true, read: true, create: false, update: false, delete: false });
    expect(res.body.data.r_buyer_offer.read).toBe(false);
    expect(res.body.data.r_asset.read).toBe(false);
  });

  test('completed account reports no pending onboarding and displays its profile', async () => {
    const state = await withSession(request(app).get('/auth/onboarding'), 'admin');
    expect(state.status).toBe(200);
    expect(state.body).toEqual({ ok: true, otpSetupRequired: false, requirePasswordChange: false });
    const profile = await withSession(request(app).get('/auth/me'), 'admin');
    expect(profile.status).toBe(200);
    expect(profile.body.user).toEqual({ user: 'qa.admin', name: 'Admin', roleName: 'Admin' });
  });

  test('seller asset list applies company connections while admin retains global view', async () => {
    const seller = await withSession(request(app).get('/api/r_asset'), 'seller');
    expect(seller.status).toBe(200);
    expect(seller.body.data.map((row) => row.id_asset)).toEqual(['101', '303']);
    expect(seller.body.meta.total).toBe(2);
    expect(prisma.r_asset.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { is_active: true, AND: [{ id_asset: { in: [101n, 303n] } }] },
    }));
    const admin = await withSession(request(app).get('/api/r_asset'), 'admin');
    expect(admin.status).toBe(200);
    expect(admin.body.data.map((row) => row.id_asset)).toEqual(['101', '202', '303']);
    expect(admin.body.meta.total).toBe(3);
  });

  test('seller reads connected asset and is denied a foreign asset', async () => {
    const own = await withSession(request(app).get('/api/r_asset/101'), 'seller');
    expect(own.status).toBe(200);
    expect(own.body.data.id_asset).toBe('101');
    const foreign = await withSession(request(app).get('/api/r_asset/202'), 'seller');
    expect(foreign.status).toBe(403);
    expect(foreign.body.error).toBe('ACCESS_DENIED');
  });

  test('admin creates a valid asset through the real catalog route', async () => {
    const res = await withSession(request(app).post('/api/r_asset'), 'admin').send({
      uin: 'qa-404', status: 'AVAILABLE', location_city: 'Bogota', location_address: 'QA',
      additional: { marca: 'Test', modelo: 'Modelo QA', anio: 2026 },
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ id_asset: '404', uin: 'QA-404', tp_asset: 'VEHICLE' });
    expect(prisma.r_asset.create).toHaveBeenCalledTimes(1);
  });

  test('seller updates connected asset and cannot update another company asset', async () => {
    const own = await withSession(request(app).put('/api/r_asset/101'), 'seller').send({ location_city: 'Medellin' });
    expect(own.status).toBe(200);
    expect(own.body.data).toMatchObject({ id_asset: '101', location_city: 'Medellin', uin: 'QA-101' });
    const foreign = await withSession(request(app).put('/api/r_asset/202'), 'seller').send({ location_city: 'Changed' });
    expect(foreign.status).toBe(403);
    expect(foreign.body.error).toBe('ACCESS_DENIED');
    expect(prisma.r_asset.update).toHaveBeenCalledTimes(1);
    expect(assets.find((row) => row.id_asset === 202n).location_city).toBe('Bogota');
  });

  test('read-only catalog permission continues denying writes', async () => {
    permissions = { is_insert: false, is_update: false, is_delete: false };
    const read = await withSession(request(app).get('/api/r_asset/101'), 'seller');
    expect(read.status).toBe(200);
    const write = await withSession(request(app).put('/api/r_asset/101'), 'seller').send({ location_city: 'Changed' });
    expect(write.status).toBe(403);
    expect(write.body.error).toBe('FORBIDDEN_UPDATE');
    expect(prisma.r_asset.update).not.toHaveBeenCalled();
  });

  test.each([
    ['buyer', 'FORBIDDEN_BUYER_MODULE'],
    ['auditor', 'FORBIDDEN_AUDITOR_MODULE'],
  ])('%s cannot access the asset catalog', async (profile, error) => {
    const res = await withSession(request(app).get('/api/r_asset'), profile);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe(error);
    expect(prisma.r_asset.findMany).not.toHaveBeenCalled();
  });

  test('buyer receives only invited lots, retains own bid and cannot see sealed competing values', async () => {
    const res = await withSession(request(app).get('/api/r_buyer_offer'), 'buyer');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data.map((row) => row.id_event)).toEqual(['301', '301']);
    expect(res.body.data.find((row) => row.tp_auction === 'SEALED_BID')).toMatchObject({
      id_asset: '101', current_offer: null, my_offer: 1000, already_bid: true, can_bid: false,
    });
    expect(res.body.data.find((row) => row.tp_auction === 'LIVE_AUCTION')).toMatchObject({
      id_asset: '303', current_offer: 9900, my_offer: 1100, already_bid: true, can_bid: true,
    });
    expect(JSON.stringify(res.body)).not.toContain('7654321.99');
  });

  test('buyer without configured invitations falls back to company-connected assets', async () => {
    invitations = 0;
    const res = await withSession(request(app).get('/api/r_buyer_offer'), 'buyer');
    expect(res.status).toBe(200);
    expect(res.body.data.map((row) => row.id_asset)).toEqual(['101', '303']);
    expect(prisma.r_auction.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      r_asset: { is: { is_active: true, r_connection: { some: { id_company: 100n, is_active: true } } } },
    }) }));
  });

  test('buyer without a company never obtains unscoped lots', async () => {
    const res = await withSession(request(app).get('/api/r_buyer_offer'), 'buyer', { companyId: undefined });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('INVALID_COMPANY_IN_TOKEN');
    expect(prisma.r_auction.findMany).not.toHaveBeenCalled();
  });

  test('non-buyer cannot enter buyer offers while admin keeps the explicit exception', async () => {
    const denied = await withSession(request(app).get('/api/r_buyer_offer'), 'seller');
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('FORBIDDEN_BUYER_ONLY');
    expect(prisma.r_auction.findMany).not.toHaveBeenCalled();
    const allowed = await withSession(request(app).get('/api/r_buyer_offer'), 'admin');
    expect(allowed.status).toBe(200);
    expect(allowed.body.data).toHaveLength(3);
  });

  test('revoked configured session cannot read business data', async () => {
    const res = await withSession(request(app).get('/api/r_asset'), 'admin', { tokenVersion: 2 });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Token revoked');
    expect(prisma.r_asset.findMany).not.toHaveBeenCalled();
  });

  test.each([undefined, null, '0', 'invalid'])('cannot submit a bid without a valid company claim: %s', async (companyId) => {
    const res = await withSession(request(app).post('/api/r_auction/402/bid'), 'buyer', { companyId }).send({ value: 8100.25 });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('INVALID_COMPANY_IN_TOKEN');
    expect(prisma.r_auction.findUnique).not.toHaveBeenCalled();
    expect(prisma.r_bid.create).not.toHaveBeenCalled();
  });

  test('invited buyer submits exactly the entered amount once', async () => {
    const res = await withSession(request(app).post('/api/r_auction/402/bid'), 'buyer').send({ value: 8100.25 });
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ id_bid: '801', id_auction: '402', id_user: '10', value: '8100.25', is_active: true });
    expect(prisma.r_bid.create).toHaveBeenCalledTimes(1);
    expect(prisma.r_bid.create).toHaveBeenCalledWith({ data: {
      id_auction: 402n, id_user: 10n, value: '8100.25', is_active: true,
    } });
  });

  test('buyer cannot bid in another company event without invitation', async () => {
    const res = await withSession(request(app).post('/api/r_auction/403/bid'), 'buyer').send({ value: 8100.25 });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('EVENT_NOT_AVAILABLE_FOR_COMPANY');
    expect(prisma.r_bid.create).not.toHaveBeenCalled();
  });

  test('bid connection fallback preserves own asset access and denies a foreign asset', async () => {
    invitations = 0;
    const own = await withSession(request(app).post('/api/r_auction/402/bid'), 'buyer').send({ value: 8100.25 });
    expect(own.status).toBe(201);
    const foreign = await withSession(request(app).post('/api/r_auction/403/bid'), 'buyer').send({ value: 8100.25 });
    expect(foreign.status).toBe(403);
    expect(foreign.body.error).toBe('ASSET_NOT_AVAILABLE_FOR_COMPANY');
    expect(prisma.r_bid.create).toHaveBeenCalledTimes(1);
  });

  test.each([undefined, '', 0, -1])('an empty or nonpositive amount never creates a bid: %s', async (value) => {
    const res = await withSession(request(app).post('/api/r_auction/402/bid'), 'buyer').send({ value });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_BID_VALUE');
    expect(prisma.r_bid.create).not.toHaveBeenCalled();
  });
});
