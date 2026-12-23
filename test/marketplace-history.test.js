'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const marketplacePath = require.resolve('../marketplace');
const load = Module._load;
Module._load = function (request, parent, isMain) {
  if (parent && parent.filename === marketplacePath) {
    if (request === 'express') {
      return { Router: () => new Proxy({}, { get: () => () => {} }) };
    }
    if (['./database', './shop', './github', './sql-store', './gist-store', './plugin-engine', './utils'].includes(request)) {
      return {};
    }
  }
  return load.call(this, request, parent, isMain);
};
const { publicHistoryOrder } = require('../marketplace');
Module._load = load;

test('history includes viewed state and only exposes accounts to the buyer', () => {
  const order = {
    id: 'order-1',
    buyer_id: 'buyer-1',
    status: 'pending',
    viewed: true,
    accounts: 'user@example.com|secret',
  };

  const buyerView = publicHistoryOrder(order, 'buyer-1');
  assert.equal(buyerView.viewed, true);
  assert.deepEqual(buyerView.accounts, ['user@example.com|secret']);

  const otherView = publicHistoryOrder(order, 'buyer-2');
  assert.equal(otherView.viewed, true);
  assert.equal(Object.prototype.hasOwnProperty.call(otherView, 'accounts'), false);
});
