'use strict';
// ledger-logic.test.js — ledger.js 纯函数测试（buildRecord / formatAmount）
const { test } = require('node:test');
const assert = require('node:assert');
const { buildRecord, formatAmount } = require('./app/ledger.js');

test('buildRecord: income with category and note', () => {
  const r = buildRecord({ type: 'income', date: '2026-11-03', amount: '5000', category: '工资', note: '十一月工资' });
  assert.strictEqual(r.type, 'income');
  assert.strictEqual(r.amount, 5000);
  assert.strictEqual(r.category, '工资');
  assert.strictEqual(r.note, '十一月工资');
});

test('buildRecord: installment with paidMonths string', () => {
  const r = buildRecord({ type: 'installment', date: '2026-10-01', total: '12000', periods: '12', item: '手机', paidMonths: '2026-10, 2026-11' });
  assert.strictEqual(r.total, 12000);
  assert.strictEqual(r.periods, 12);
  assert.deepStrictEqual(r.paidMonths, ['2026-10', '2026-11']);
});

test('buildRecord: expense without optional fields', () => {
  const r = buildRecord({ type: 'expense', date: '2026-11-03', amount: '50' });
  assert.strictEqual(r.type, 'expense');
  assert.strictEqual(r.amount, 50);
  assert.ok(!r.category);
  assert.ok(!r.item);
});

test('buildRecord: expense with image field (T4 attachment)', () => {
  const r = buildRecord({ type: 'expense', date: '2026-11-03', amount: '88', category: '餐饮', image: 'ledgerimg_abc.jpg' });
  assert.strictEqual(r.type, 'expense');
  assert.strictEqual(r.amount, 88);
  assert.strictEqual(r.category, '餐饮');
  assert.strictEqual(r.image, 'ledgerimg_abc.jpg');
});

test('buildRecord: installment with image and no item (T4 removes item)', () => {
  const r = buildRecord({ type: 'installment', date: '2026-10-01', total: '12000', periods: '12', image: 'ledgerimg_def.jpg' });
  assert.strictEqual(r.total, 12000);
  assert.strictEqual(r.periods, 12);
  assert.strictEqual(r.image, 'ledgerimg_def.jpg');
  assert.ok(!r.item);
});

test('buildRecord: expense without item keeps no item key', () => {
  const r = buildRecord({ type: 'expense', date: '2026-11-03', amount: '33' });
  assert.ok(!('item' in r));
});

test('formatAmount: formats with yen sign and 2 decimals', () => {
  assert.strictEqual(formatAmount(5000), '¥5000.00');
  assert.strictEqual(formatAmount(33.5), '¥33.50');
  assert.strictEqual(formatAmount(0), '¥0.00');
});
