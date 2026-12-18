import assert from 'node:assert/strict';
import test from 'node:test';
import { seedDescriptionRows, descriptionTotal } from '../src/utils/pv-description-rows.js';
import type { InvoiceLine } from '../src/types/pv-workflow.types.js';

test('multiple invoices seed ordered item/tax/deduction rows with source links and legacy invoices still seed one row', () => {
  const base: InvoiceLine = {
    id: 'one',
    vendor: 'Vendor',
    invoiceNumber: '1',
    date: '2026-10-28',
    dueDate: '2026-11-17',
    description: 'Jasa',
    subtotal: 22313407,
    tax: 182083,
    fileName: 'invoice.pdf',
    sourceKind: 'manual',
    items: [
      { description: 'Jasa keamanan', amount: 20691216 },
      { description: 'Management Fee 8%', amount: 1655297 },
      { description: 'PPN', amount: 182083 },
      { description: 'PPH 23', amount: -33106 },
    ],
  };
  const rows = seedDescriptionRows([base, { ...base, id: 'two', invoiceNumber: '2' }]);
  assert.equal(rows.recorded.length, 8);
  assert.equal(new Set(rows.recorded.map((row) => row.id)).size, 8);
  assert.deepEqual(
    rows.recorded.map((row) => row.sourceInvoiceId),
    ['one', 'one', 'one', 'one', 'two', 'two', 'two', 'two'],
  );
  assert.equal(descriptionTotal(rows, true), 44990980);
  const legacy = seedDescriptionRows([{ ...base, items: undefined }]);
  assert.equal(legacy.recorded.length, 1);
  assert.equal(descriptionTotal(legacy, true), 22495490);
});

test('negative PV rows are allowed but still require descriptions on submit, whole rupiah, and a positive net total', () => {
  const positive = { id: 'pos', description: 'Jasa', amount: 1000 };
  const negative = { id: 'neg', description: 'PPh', amount: -100 };
  assert.equal(descriptionTotal({ recorded: [positive, negative], paid: [] }, true), 900);
  assert.throws(
    () => descriptionTotal({ recorded: [{ ...negative, amount: -1.5 }, positive], paid: [] }, true),
    /rupiah \(Rp\) harus bulat/,
  );
  for (const invalid of [
    [{ ...negative, description: '' }, positive],
    [negative],
    [{ ...negative, amount: -2147483648 }],
    [{ ...negative, amount: Number.NaN }, positive],
  ])
    assert.throws(() => descriptionTotal({ recorded: invalid, paid: [] }, true));
  assert.equal(
    descriptionTotal({ recorded: [{ ...negative, description: '' }], paid: [] }, false),
    -100,
  );
});
