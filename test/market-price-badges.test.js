const test = require('node:test');
const assert = require('node:assert/strict');
const { PublicKey } = require('@solana/web3.js');
const { OrderSide } = require('@staratlas/factory');
const { LmMarketBot } = require('../dist/bot');

const atlas = 'ATLASXmbPQxBUYbxPsV97usA3fPQYEqzQBUHgiFCUsXx';
const usdc = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const raw = 'FeorejFjRRAfusN9Fg3WjEZ1dRCf74o6xwT5vDt3R34J';
const mint = PublicKey.default;
const order = (uiPrice, orderType, currencyMint = atlas, orderQtyRemaining = 100) =>
  ({ owner: 'other', uiPrice, orderType, currencyMint, orderQtyRemaining });

function fixture() {
  return Object.assign(Object.create(LmMarketBot.prototype), {
    wallet: { publicKey: mint }, checkIntervalMs: 60000,
    config: { assetRules: [], minSellQuantity: 1, relevantBuyOrderPct: 10, relevantSellOrderPct: 10 },
    marketLeaderCache: new Map(), marketOrderSnapshotCache: new Map(),
    localMarketBuyContextCache: new Map(), localMarketSellContextCache: new Map(),
    diagnostics: { hit() {}, load: (_, key, read) => read() },
    logger: { warn: (...args) => assert.fail(String(args)) },
  });
}

test('buy and sell targets move one quote tick and respect price limits', () => {
  const bot = fixture();
  for (const [currency, high, low] of [['ATLAS', 0.00100001, 0.00099999], ['USDC', 0.001001, 0.000999]]) {
    const book = [order(0.001)];
    assert.equal(bot.getTargetBuyPrice(book, 1, 1, { currency }), high);
    assert.equal(bot.getTargetSellPrice(book, 0, 1, null, currency), low);
    assert.equal(bot.getTargetBuyPrice(book, 0.001, 1, { currency }), 0.001);
    assert.equal(bot.getTargetSellPrice(book, 0.001, 1, null, currency), 0.001);
  }
  assert.equal(bot.getTargetBuyPrice([order(0.001), order(0.00099997)], 0.001, 1), 0.00099998);
});

test('badges use one trading snapshot, no context lookups, and clear on expiry or invalidation', async () => {
  const bot = fixture();
  bot.config.assetRules = ['buy', 'sell'].map(side =>
    ({ side, asset: 'Test:' + raw, starbase: 'CSS', group: 'resources', quantity: 100 }));
  const context = { certificateResource: { mint } };
  bot.localMarketBuyContextCache.set('CSS:' + raw, { context });
  let calls = 0;
  let contexts = 0;
  bot.resolveLocalMarketBuyContext = bot.resolveLocalMarketSellContext = async () => { contexts++; return context; };
  bot.gm = { getOpenOrdersForAsset: async () => {
    calls++;
    return [order(0.00100001, OrderSide.Buy), order(0.00099999, OrderSide.Sell),
      order(1, OrderSide.Buy, atlas, 9), order(0.0001, OrderSide.Sell, atlas, 9),
      order(0.001, OrderSide.Buy, usdc)];
  } };
  bot.readMyOpenOrdersForResource = async () => [];
  const rows = ['buy', 'sell', 'buy'].map((side, i) =>
    ({ side, mint: mint.toBase58(), price: 0.001, currency: i === 2 ? 'USDC' : 'ATLAS' }));
  const badges = async () => (await bot.annotateMarketLeaders(rows)).map(row => row.marketLeader);
  const none = [undefined, undefined, undefined];
  assert.deepEqual(await badges(), none);
  await bot.readMarketOrderSnapshot({ mint });
  assert.deepEqual(await badges(), [undefined, undefined, 'hb']);
  rows[0].price = 0.00100001 + Number.EPSILON;
  rows[1].price = 0.00099999;
  assert.deepEqual(await badges(), ['hb', 'ba', 'hb']);
  for (const entry of bot.marketLeaderCache.values()) entry.expiresAt = 0;
  assert.deepEqual(await badges(), none);
  bot.marketLeaderCache.clear();
  assert.deepEqual(await badges(), none);
  assert.equal(calls, 1);
  assert.equal(contexts, 0);
});
