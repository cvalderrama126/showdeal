'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Run the actual frontend module with controlled API responses and DOM controls.
// No database, browser account, or real bid is used by these regressions.
async function openOffers(initialRows) {
  let apiRows = initialRows;
  const controls = new Map();
  function control(id) {
    let html = '';
    const element = {
      value: '',
      disabled: false,
      listeners: {},
      addEventListener(type, handler) { this.listeners[type] = handler; },
      get innerHTML() { return html; },
      set innerHTML(value) {
        html = value;
        if (id !== 'buyerOfferRows') return;
        for (const key of controls.keys()) {
          if (key.startsWith('buyerBidInput_')) controls.delete(key);
        }
        for (const match of value.matchAll(/<input\b[^>]*>/g)) {
          const inputId = match[0].match(/\bid="([^"]*)"/)[1];
          const input = control(inputId);
          input.value = match[0].match(/\bvalue="([^"]*)"/)?.[1] || '';
          input.disabled = /\sdisabled(?:\s|>)/.test(match[0]);
          controls.set(inputId, input);
        }
      },
    };
    return element;
  }
  for (const id of [
    'buyerOfferRoot', 'buyerOfferRows', 'buyerOfferAlert', 'buyerEventSelect',
    'buyerExcelFile', 'buyerExcelFileName', 'btnBuyerOfferRefresh',
    'btnBuyerTemplate', 'btnBuyerUploadExcel',
  ]) controls.set(id, control(id));
  const request = jest.fn(async (_url, options) => (
    options?.method === 'POST' ? { ok: true } : { data: apiRows }
  ));
  const source = fs.readFileSync(
    path.join(__dirname, '../public/modules/r_buyer_offer/r_buyer_offer.js'), 'utf8'
  );
  const init = vm.runInNewContext(`${source}\ninit_r_buyer_offer;`, {
    document: { getElementById: (id) => controls.get(id) || null },
    window: { SD_API: { request } },
  });
  await init();
  return {
    controls,
    request,
    setRows(rows) { apiRows = rows; },
    async submit(assetId = 101, auctionId = 201) {
      const button = {
        disabled: false,
        getAttribute(name) {
          return { 'data-asset-id': String(assetId), 'data-auction-id': String(auctionId) }[name];
        },
      };
      await controls.get('buyerOfferRows').listeners.click({
        target: { closest: () => button },
      });
    },
  };
}

function asset(overrides = {}) {
  return {
    id_asset: 101,
    id_auction: 201,
    id_event: 301,
    event_status: 'VIGENTE',
    tp_auction: 'LIVE_AUCTION',
    can_bid: true,
    already_bid: false,
    current_offer: 7500,
    my_offer: 0,
    ...overrides,
  };
}

describe('Judicial lot offer inputs', () => {
  test.each([
    ['LIVE_AUCTION', 7500],
    ['LIVE_AUCTION', 0],
    ['LIVE_AUCTION', null],
    ['SEALED_BID', null],
    ['SEALED_BID', 76543.21],
  ])('starts empty for %s with current offer %s', async (tp_auction, current_offer) => {
    const { controls } = await openOffers([asset({ tp_auction, current_offer })]);
    expect(controls.get('buyerBidInput_101').value).toBe('');
  });

  test('keeps the live reference price visible outside the empty input', async () => {
    const { controls } = await openOffers([asset({ my_offer: 5000 })]);
    expect(controls.get('buyerOfferRows').innerHTML).toContain('<td>$ 7.500,00</td>');
    expect(controls.get('buyerOfferRows').innerHTML).toContain('<td>$ 5.000,00</td>');
    expect(controls.get('buyerBidInput_101').value).toBe('');
  });

  test.each([
    { already_bid: true, my_offer: 0 },
    { already_bid: false, my_offer: 5000 },
  ])('keeps submitted sealed bids locked: %j', async (submitted) => {
    const { controls } = await openOffers([asset({ tp_auction: 'SEALED_BID', ...submitted })]);
    expect(controls.get('buyerBidInput_101')).toBeUndefined();
    expect(controls.get('buyerOfferRows').innerHTML).toContain('Oferta registrada');
  });

  test('does not submit a bid when the input is empty', async () => {
    const screen = await openOffers([asset()]);
    await screen.submit();
    expect(screen.request).toHaveBeenCalledTimes(1);
    expect(screen.controls.get('buyerOfferAlert').innerHTML).toContain('mayor a cero');
  });

  test('submits only the amount explicitly typed and clears after reload', async () => {
    const screen = await openOffers([asset()]);
    screen.controls.get('buyerBidInput_101').value = '8100.25';
    await screen.submit();
    expect(screen.request).toHaveBeenCalledWith('/api/r_auction/201/bid', {
      method: 'POST', body: { value: 8100.25 },
    });
    expect(screen.controls.get('buyerBidInput_101').value).toBe('');
  });

  test('refresh and switching lots do not populate a bid amount', async () => {
    const screen = await openOffers([asset()]);
    screen.controls.get('buyerBidInput_101').value = '9000';
    screen.controls.get('btnBuyerOfferRefresh').listeners.click();
    await new Promise((resolve) => setImmediate(resolve));
    expect(screen.controls.get('buyerBidInput_101').value).toBe('');

    screen.setRows([asset(), asset({ id_asset: 102, id_auction: 202, id_event: 302, current_offer: 42000 })]);
    screen.controls.get('buyerEventSelect').value = '302';
    screen.controls.get('buyerEventSelect').listeners.change();
    await new Promise((resolve) => setImmediate(resolve));
    expect(screen.controls.get('buyerBidInput_101')).toBeUndefined();
    expect(screen.controls.get('buyerBidInput_102').value).toBe('');
  });
});
