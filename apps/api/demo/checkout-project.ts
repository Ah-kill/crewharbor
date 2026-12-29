/**
 * The small JavaScript project the demo works on: a checkout that splits an order between
 * several people. It has no dependencies, its tests run with `node --test`, and the bug in
 * `src/split.js` is real: each share is rounded on its own, so the shares do not add up.
 *
 * The files are strings here, not files on disk, so that the API's own test runner never
 * mistakes this project's tests for its own.
 */

export const SPLIT_FILE = 'src/split.js';
export const REFUND_FILE = 'src/refund.js';
export const TEST_FILE = 'test/split.test.js';
export const REPAIR_SCRIPT = 'scripts/repair-shares.js';

const splitFile = (body: string) => `/**
 * Splits an order total between several people.
 * Amounts are whole cents, so every share is a whole number of cents too.
 */
export function splitPayment(totalCents, people) {
  if (!Number.isInteger(people) || people < 1) throw new RangeError('people must be 1 or more');
${body}
}
`;

/** As committed. 1000 cents between 3 people gives 333 + 333 + 333 = 999. */
export const SPLIT_ORIGINAL_BODY = `  const share = Math.round(totalCents / people);
  return Array(people).fill(share);`;

/**
 * The first fix. Right for payments, wrong for refunds: Math.floor rounds a negative total
 * away from zero while % keeps its sign, so -1000 between 3 people gives -1002.
 */
export const SPLIT_FIRST_FIX_BODY = `  const share = Math.floor(totalCents / people);
  const leftover = totalCents % people;
  // The first people pay one cent more until the leftover cents are used up.
  return Array.from({ length: people }, (_, i) => share + (i < leftover ? 1 : 0));`;

/** The second fix: a refund is the exact mirror of the payment. */
export const SPLIT_FINAL_BODY = `  const share = Math.trunc(totalCents / people);
  const leftover = totalCents % people;
  // Leftover cents go one each to the first people. A refund has a negative total and so
  // negative leftovers, which means each person gets back exactly what they paid.
  return Array.from({ length: people }, (_, i) => share + (i < Math.abs(leftover) ? Math.sign(leftover) : 0));`;

export const SPLIT_ORIGINAL = splitFile(SPLIT_ORIGINAL_BODY);
export const SPLIT_FIRST_FIX = splitFile(SPLIT_FIRST_FIX_BODY);
export const SPLIT_FINAL = splitFile(SPLIT_FINAL_BODY);

export const TEST_ORIGINAL = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitPayment } from '../src/split.js';
import { createOrder } from '../src/order.js';

test('splits an even amount equally', () => {
  assert.deepEqual(splitPayment(4500, 2), [2250, 2250]);
});

test('one person pays everything', () => {
  assert.deepEqual(splitPayment(1999, 1), [1999]);
});

test('refuses to split between nobody', () => {
  assert.throws(() => splitPayment(1000, 0), RangeError);
});

test('an order keeps the share of each person', () => {
  assert.deepEqual(createOrder('A-1', 8640, 6).shares, [1440, 1440, 1440, 1440, 1440, 1440]);
});
`;

/** Added by the developer before the first fix. */
export const TEST_UNEVEN = `
test('the shares of an uneven amount add up to the total', () => {
  for (const [total, people] of [[1000, 3], [1999, 4], [100, 8]]) {
    const shares = splitPayment(total, people);
    assert.equal(shares.reduce((a, b) => a + b, 0), total, total + ' cents between ' + people);
  }
});
`;

/** Added by the developer after QA found that refunds are wrong. */
export const TEST_REFUND_IMPORT = `import { refundShares } from '../src/refund.js';
`;
export const TEST_REFUND = `
test('a refund gives each person back exactly what they paid', () => {
  const order = createOrder('A-2', 1000, 3);
  assert.deepEqual(refundShares(order), order.shares.map((share) => -share));
});
`;

const README = `# Checkout

Splits an order between several people and prepares one payment for each of them.

    npm test                    run the tests
    npm run db:repair-shares    recalculate the shares saved in data/orders.json

Amounts are always whole cents. There are no dependencies.

This is the example project of the Crewharbor demo. It contains a real bug: ask the agent team
to find out why the shares of a split payment do not add up to the order total.
`;

export const CHECKOUT_FILES: Record<string, string> = {
  'README.md': README,
  'package.json': `${JSON.stringify(
    {
      name: 'fernhill-checkout',
      version: '1.4.0',
      private: true,
      type: 'module',
      scripts: { test: 'node --test', 'db:repair-shares': `node ${REPAIR_SCRIPT}` },
    },
    null,
    2,
  )}\n`,
  [SPLIT_FILE]: SPLIT_ORIGINAL,
  'src/order.js': `import { splitPayment } from './split.js';

export function createOrder(id, totalCents, people) {
  return { id, totalCents, people, shares: splitPayment(totalCents, people) };
}
`,
  [REFUND_FILE]: `import { splitPayment } from './split.js';

/** A refund is the same split with a negative total: everyone gets back what they paid. */
export function refundShares(order) {
  return splitPayment(-order.totalCents, order.people);
}
`,
  'src/money.js': `/** 1999 -> "19.99" */
export function formatCents(cents) {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return sign + Math.floor(abs / 100) + '.' + String(abs % 100).padStart(2, '0');
}
`,
  [REPAIR_SCRIPT]: `// Recalculates the shares saved in data/orders.json with the current split code.
import { readFile, writeFile } from 'node:fs/promises';
import { splitPayment } from '../src/split.js';
import { formatCents } from '../src/money.js';

const file = new URL('../data/orders.json', import.meta.url);
const orders = JSON.parse(await readFile(file, 'utf8'));
const sum = (shares) => shares.reduce((a, b) => a + b, 0);

let repaired = 0;
for (const order of orders) {
  const before = sum(order.shares);
  if (before === order.totalCents) continue;
  order.shares = splitPayment(order.totalCents, order.people);
  repaired++;
  console.log(order.id + ': shares added up to ' + formatCents(before) + ', now ' + formatCents(sum(order.shares)));
}

const rows = orders.map((order) => '  ' + JSON.stringify(order));
await writeFile(file, '[\\n' + rows.join(',\\n') + '\\n]\\n');
console.log(repaired + ' of ' + orders.length + ' orders repaired');
`,
  // Saved by the code above before the fix, so three of the five do not add up.
  'data/orders.json': `[
  {"id":"A-1001","totalCents":1000,"people":3,"shares":[333,333,333]},
  {"id":"A-1002","totalCents":4500,"people":2,"shares":[2250,2250]},
  {"id":"A-1003","totalCents":1999,"people":4,"shares":[500,500,500,500]},
  {"id":"A-1004","totalCents":8640,"people":6,"shares":[1440,1440,1440,1440,1440,1440]},
  {"id":"A-1005","totalCents":100,"people":8,"shares":[13,13,13,13,13,13,13,13]}
]
`,
  [TEST_FILE]: TEST_ORIGINAL,
};
