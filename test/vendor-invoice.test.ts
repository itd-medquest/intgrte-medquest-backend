import assert from 'node:assert/strict';
import test from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import { parseVendorInvoices, vendorAmount } from '../src/utils/parsers/vendor-invoice.js';
import type { PdfPage, PdfToken } from '../src/utils/parsers/pdf.js';
import { readVendorInvoice } from '../src/services/payment-voucher-reading.service.js';

const token = (text: string, x: number, y: number): PdfToken => ({
  text,
  x,
  y,
  width: text.length * 5,
});
function example(number = 'INV-TEST-001'): PdfPage {
  return {
    width: 600,
    extraction: 'text',
    tokens: [
      token('PT CONTOH VENDOR', 30, 780),
      token('INVOICE', 450, 780),
      token(`No. ${number}`, 450, 755),
      token('Bill to: PT CUSTOMER', 30, 730),
      token('Dated 25 Nov 2026', 400, 710),
      token('Payment Due 25 Dec 2026', 400, 690),
      token('No', 25, 650),
      token('Item', 100, 650),
      token('No', 280, 650),
      token('SO', 300, 650),
      token('Qty', 350, 650),
      token('Amount', 480, 650),
      token('1', 25, 620),
      token('Barang A', 50, 620),
      token('PO/1234', 260, 620),
      token('2', 350, 620),
      token('Rp 500.000', 480, 620),
      token('2', 25, 595),
      token('Barang B', 50, 595),
      token('PO/5678', 260, 595),
      token('1', 350, 595),
      token('Rp 500.000', 480, 595),
      token('Sub Total: Rp 1.000.000', 400, 550),
      token('VAT 11%: Rp 0', 400, 530),
      token('Bank Account No', 30, 510),
      token('Total: Rp 1.000.000', 400, 510),
      token('A/C: 0012345678', 30, 490),
      token('A/N: PT CONTOH VENDOR', 30, 470),
      token('Bank: BCA Cabang Contoh', 30, 450),
    ],
  };
}
test('quantity and unit price are retained when their product matches the printed extended amount', () => {
  const page = example('INV-QUANTITY');
  page.tokens.push(
    token('Price', 410, 650),
    token('Rp 250.000', 400, 620),
    token('Rp 500.000', 400, 595),
  );
  const [invoice] = parseVendorInvoices([page]);
  assert.equal(invoice.items?.[0].quantity, 2);
  assert.equal(invoice.items?.[0].unitPrice, 250000);
  assert.equal(invoice.items?.[1].quantity, 1);
  assert.equal(invoice.items?.[1].unitPrice, 500000);
});

test('vendor fields come from the seller and monetary values, not the customer or VAT percentage', () => {
  const [invoice] = parseVendorInvoices([example()]);
  assert.equal(invoice.vendor, 'PT CONTOH VENDOR');
  assert.equal(invoice.invoiceNumber, 'INV-TEST-001');
  assert.equal(invoice.date, '2026-11-25');
  assert.equal(invoice.dueDate, '2026-12-25');
  assert.equal(invoice.description, 'Barang A; Barang B');
  assert.equal(invoice.subtotal, 1000000);
  assert.equal(invoice.tax, 0);
  assert.deepEqual(invoice.paidTo, {
    name: 'PT CONTOH VENDOR',
    bank: 'BCA',
    accountNumber: '0012345678',
  });
  assert.deepEqual(invoice.reading.warnings, []);
});
test('money accepts Indonesian and English separators without losing the actual decimal value', () => {
  for (const text of ['Rp 1.250.000', 'IDR 1,250,000.00', '1.250.000,00'])
    assert.equal(vendorAmount(text), 1250000);
  assert.equal(vendorAmount('1.250,50'), 1250.5);
  assert.equal(vendorAmount('11%'), undefined);
  assert.equal(vendorAmount('NaN'), undefined);
  assert.equal(vendorAmount('USD 212.10'), 212.1);
  assert.equal(vendorAmount('€ 1.234,56'), 1234.56);
  assert.equal(vendorAmount('£ 212.10'), 212.1);
});

for (const [currency, symbol] of [
  ['USD', '$'],
  ['EUR', '€'],
  ['GBP', '£'],
  ['CNY', 'CNY'],
  ['CNY', 'RMB'],
  ['CNY', 'CN¥'],
  ['CNY', '￥'],
] as const)
  test(`foreign ${currency} (${symbol}) invoice keeps each item and two-decimal amounts without converting or rounding to IDR`, () => {
    const page = example();
    page.tokens = page.tokens.map((item) => ({
      ...item,
      text: item.text
        .replace('Rp 500.000', `${symbol} 106.05`)
        .replace('Rp 1.000.000', `${symbol} 212.10`)
        .replace('Rp 0', `${symbol} 0.00`),
    }));
    const [invoice] = parseVendorInvoices([page]);
    assert.equal(invoice.currency, currency);
    if (symbol === '￥') assert.ok(invoice.reading.warnings.some((warning) => warning.includes('yuan atau yen')));
    assert.equal(invoice.subtotal, 212.1);
    assert.equal(invoice.tax, 0);
    assert.deepEqual(
      invoice.items?.map((item) => item.amount),
      [106.05, 106.05],
    );
    assert.ok(!invoice.reading.warnings.some((warning) => warning.includes('dibulatkan')));
  });
test('continuation pages do not create duplicate rows; distinct invoice numbers do', () => {
  const extra: PdfPage = {
    width: 600,
    tokens: [token('Catatan tambahan', 30, 760)],
    extraction: 'text',
  };
  const invoices = parseVendorInvoices([example('INV-001'), extra, example('INV-002')]);
  assert.equal(invoices.length, 2);
  assert.deepEqual(
    invoices.map((invoice) => invoice.invoiceNumber),
    ['INV-001', 'INV-002'],
  );
});

test('a total with trailing currency is retained when it is the only monetary summary', () => {
  const page = example();
  page.tokens = page.tokens
    .filter((item) => !/Sub Total|VAT/.test(item.text))
    .map((item) => ({
      ...item,
      text: item.text
        .replace('Rp 500.000', '106.05 USD')
        .replace('Total: Rp 1.000.000', 'Total: 212.10 USD'),
    }));
  const [invoice] = parseVendorInvoices([page]);
  assert.equal(invoice.currency, 'USD');
  assert.equal(invoice.subtotal, 212.1);
  assert.equal(invoice.tax, 0);
});
test('unknown layouts report missing fields instead of inventing amounts or invoice identity', () => {
  const [invoice] = parseVendorInvoices([
    { width: 600, tokens: [token('Tidak ada tagihan', 30, 760)], extraction: 'text' },
  ]);
  assert.equal(invoice.invoiceNumber, '');
  assert.equal(invoice.subtotal, 0);
  assert.ok(invoice.reading.warnings.some((warning) => warning.includes('Nominal')));
  assert.ok(invoice.reading.warnings.some((warning) => warning.includes('Nomor invoice')));
});
test('source total is retained when discount or other deductions make subtotal plus tax differ', () => {
  const page = example();
  page.tokens = page.tokens.map((item) =>
    item.text === 'Total: Rp 1.000.000' ? { ...item, text: 'Total: Rp 900.000' } : item,
  );
  const [invoice] = parseVendorInvoices([page]);
  assert.equal(invoice.subtotal + invoice.tax, 900000);
  assert.ok(invoice.reading.warnings.some((warning) => warning.includes('diskon')));
});

function boxedLayout(): PdfPage {
  return {
    width: 600,
    extraction: 'ocr',
    confidence: 87,
    tokens: [
      token('PT CONTOH SECURITY', 60, 706),
      token('DATE', 438, 706),
      token('Alamat vendor', 60, 695),
      token('28 October 2026', 450, 695),
      token('INVOICE NO.', 438, 685),
      token('NPWP 12.345.678.9-000.000', 60, 674),
      token('INV/TEST-HL/26/X/103', 435, 674),
      token('ORDER NO.', 438, 663),
      token('SPH/002/TEST/2026', 435, 652),
      token('DUE DATE', 438, 642),
      token('BILL TO', 60, 632),
      token('17 November2026', 435, 632),
      token('PT CUSTOMER', 60, 620),
      token('Description', 196, 553),
      token('Total Price', 463, 553),
      token('Project jasa keamanan', 98, 542),
      token('1', 80, 531),
      token('Reimburse biaya tenaga kerja', 98, 531),
      token('HL Periode 21 September - 20 Oktober 2026', 120, 520),
      token('1', 340, 520),
      token('20.691.216', 400, 520),
      token('20.691.216', 485, 520),
      token('2', 80, 499),
      token('Management Fee 8%', 98, 499),
      token('1', 340, 499),
      token('1.655.297', 400, 499),
      token('1.655.297', 485, 499),
      token('Please make payment to:', 60, 470),
      token('SUBTOTAL', 399, 470),
      token('22.346.513', 485, 470),
      token('BRI / 0012-3456-7890 / PT CONTOH SECURITY', 60, 463),
      token('DPP Nilai Lain', 391, 463),
      token('1.517.356', 489, 463),
      token('VAT', 421, 449),
      token('182.083', 495, 449),
      token('SUB TOTAL AFTER TAX', 359, 437),
      token('22.528.596', 485, 437),
      token('PPH 23', 412, 426),
      token('33.106', 498, 426),
      token('Balance Due', 396, 414),
      token('22.495.490', 469, 414),
    ],
  };
}

test('boxed metadata, centered headers and a separate tax summary retain the payable balance and bank', () => {
  const [invoice] = parseVendorInvoices([boxedLayout()]);
  assert.equal(invoice.vendor, 'PT CONTOH SECURITY');
  assert.equal(invoice.invoiceNumber, 'INV/TEST-HL/26/X/103');
  assert.equal(invoice.date, '2026-10-28');
  assert.equal(invoice.dueDate, '2026-11-17');
  assert.equal(invoice.tax, 182083);
  assert.equal(invoice.subtotal + invoice.tax, 22495490);
  assert.deepEqual(invoice.items, [
    {
      description:
        'Project jasa keamanan; Reimburse biaya tenaga kerja; HL Periode 21 September - 20 Oktober 2026',
      amount: 20691216,
    },
    { description: 'Management Fee 8%', amount: 1655297 },
    { description: 'PPN', amount: 182083 },
    { description: 'PPH 23', amount: -33106 },
  ]);
  assert.equal(
    invoice.description,
    'Project jasa keamanan; Reimburse biaya tenaga kerja; HL Periode 21 September - 20 Oktober 2026; Management Fee 8%',
  );
  assert.deepEqual(invoice.paymentAccounts, [
    { name: 'PT CONTOH SECURITY', bank: 'BRI', accountNumber: '001234567890' },
  ]);
  assert.deepEqual(invoice.paidTo, invoice.paymentAccounts?.[0]);
  assert.ok(
    invoice.reading.warnings.some(
      (warning) => warning.includes('PPh Rp 33.106') && warning.includes('Rp 22.495.490'),
    ),
  );
});

test('a missing boxed invoice number is not replaced by the order number or service-period date', () => {
  const page = boxedLayout();
  page.tokens = page.tokens.filter(
    (item) => !['INV/TEST-HL/26/X/103', '28 October 2026', '17 November2026'].includes(item.text),
  );
  const [invoice] = parseVendorInvoices([page]);
  assert.equal(invoice.invoiceNumber, '');
  assert.equal(invoice.date, '');
  assert.equal(invoice.dueDate, '');
});

test('DPP is a fallback base and never overwrites an explicit subtotal; after-tax subtotal is not VAT', () => {
  const page = boxedLayout();
  page.tokens = page.tokens.filter((item) => ![414, 426].includes(item.y));
  const [invoice] = parseVendorInvoices([page]);
  assert.equal(invoice.subtotal, 22346513);
  assert.equal(invoice.tax, 182083);
  assert.equal(invoice.subtotal + invoice.tax, 22528596);
});

test('item amounts use extended prices and keep wrapped descriptions instead of quantities or unit prices', () => {
  const page = example();
  page.tokens.push(token('Keterangan lanjutan barang A', 50, 610));
  const [invoice] = parseVendorInvoices([page]);
  assert.deepEqual(invoice.items, [
    { description: 'Barang A; Keterangan lanjutan barang A', amount: 500000 },
    { description: 'Barang B', amount: 500000 },
  ]);
});

test('a tax percentage alone never becomes a charge and mismatching details fall back to the printed total with a warning', () => {
  const page = example();
  page.tokens = page.tokens.map((item) =>
    item.text === 'VAT 11%: Rp 0'
      ? { ...item, text: 'VAT 11%' }
      : item.text === 'Total: Rp 1.000.000'
        ? { ...item, text: 'Total: Rp 900.000' }
        : item,
  );
  const [invoice] = parseVendorInvoices([page]);
  assert.equal(invoice.items?.length, 1);
  assert.equal(invoice.items?.[0].amount, 900000);
  assert.ok(invoice.reading.warnings.some((warning) => warning.includes('Rincian item')));
});

test('multiple invoice groups each retain their own items, VAT and negative withholding without DPP or gross-total duplicates', () => {
  const one = boxedLayout();
  const two = boxedLayout();
  two.tokens = two.tokens.map((item) =>
    item.text === 'INV/TEST-HL/26/X/103' ? { ...item, text: 'INV/TEST-HL/26/X/104' } : item,
  );
  const invoices = parseVendorInvoices([one, two]);
  assert.equal(invoices.length, 2);
  assert.ok(invoices.every((invoice) => invoice.items?.length === 4));
  assert.equal(
    invoices.flatMap((invoice) => invoice.items ?? []).reduce((sum, item) => sum + item.amount, 0),
    44990980,
  );
  assert.ok(invoices.every((invoice) => invoice.items?.at(-1)?.amount === -33106));
});

for (const taxLine of ['VAT 11%: Rp 0', 'VAT 11%', ''])
  test(`three untaxed items use their extended amounts and omit tax rows (${taxLine || 'no tax label'})`, () => {
    const page = example();
    page.tokens = page.tokens.filter((item) => item.y > 620 || item.y < 550);
    page.tokens = page.tokens.filter((item) => item.y !== 530);
    page.tokens.push(token('Sub Total: Rp 8.775.000', 400, 550));
    if (taxLine) page.tokens.push(token(taxLine, 400, 530));
    page.tokens = page.tokens.map((item) =>
      item.text === 'Total: Rp 1.000.000' ? { ...item, text: 'Total: Rp 8.775.000' } : item,
    );
    const labels = ['LABEL SERAQU ANTI-A', 'LABEL SERAQU ANTI-B', 'LABEL SERAQU ANTI-D'];
    labels.forEach((description, index) => {
      const y = 620 - index * 20;
      page.tokens.push(
        token(String(index + 1), 25, y),
        token(description, 50, y),
        token('WSO/2609324', 260, y),
        token('45000', 350, y),
        token('65', 420, y),
        token('2.925.000', 480, y),
      );
    });
    const [invoice] = parseVendorInvoices([page]);
    assert.equal(invoice.tax, 0);
    assert.equal(invoice.subtotal + invoice.tax, 8775000);
    assert.deepEqual(
      invoice.items,
      labels.map((description) => ({ description, amount: 2925000 })),
    );
  });

test('a missing invoice date does not borrow the due date stored below its label', () => {
  const page = boxedLayout();
  page.tokens = page.tokens.filter((item) => item.text !== '28 October 2026');
  const [invoice] = parseVendorInvoices([page]);
  assert.equal(invoice.date, '');
  assert.equal(invoice.dueDate, '2026-11-17');
});

test(
  'local OCR reads boxed values under right-column labels beside unrelated seller text',
  { timeout: 120000 },
  async () => {
    const canvas = createCanvas(1800, 2400);
    const context = canvas.getContext('2d');
    context.scale(3, 3);
    context.fillStyle = '#fff';
    context.fillRect(0, 0, 600, 800);
    context.fillStyle = '#000';
    context.strokeStyle = '#000';
    context.lineWidth = 0.5;
    context.font = '10px Arial';
    context.fillText('PT CONTOH SECURITY', 60, 70);
    context.fillText('Alamat vendor, Jakarta', 60, 85);
    context.fillText('NPWP 12.345.678.9-000.000', 60, 115);
    for (const [label, value, y] of [
      ['DATE', '28 October 2026', 70],
      ['INVOICE NO.', 'INV/TEST-HL/26/X/103', 100],
      ['DUE DATE', '17 November 2026', 130],
    ] as const) {
      context.fillText(label, 438, y);
      context.strokeRect(434, y + 4, 120, 15);
      context.font = '9px Arial';
      context.fillText(value, 442, y + 15);
      context.font = '10px Arial';
    }
    for (const [line, y] of [
      ['Description: Jasa keamanan', 230],
      ['Subtotal: 1.000.000', 300],
      ['VAT: 0', 320],
      ['Balance Due: 1.000.000', 340],
      ['BRI / 0012-3456-7890 / PT CONTOH SECURITY', 400],
    ] as const)
      context.fillText(line, 60, y);
    const [invoice] = (await readVendorInvoice(canvas.toBuffer('image/png'))).invoices;
    assert.equal(invoice.reading.method, 'ocr');
    assert.equal(invoice.vendor, 'PT CONTOH SECURITY');
    assert.equal(invoice.invoiceNumber, 'INV/TEST-HL/26/X/103');
    assert.equal(invoice.date, '2026-10-28');
    assert.equal(invoice.dueDate, '2026-11-17');
    assert.equal(invoice.subtotal + invoice.tax, 1000000);
    assert.equal(invoice.paidTo.bank, 'BRI');
    assert.equal(invoice.paidTo.accountNumber, '001234567890');
  },
);

function pdf(objects: Buffer[]) {
  const chunks = [Buffer.from('%PDF-1.4\n')];
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.concat(chunks).length);
    chunks.push(Buffer.from(`${index + 1} 0 obj\n`), object, Buffer.from('\nendobj\n'));
  });
  const xref = Buffer.concat(chunks).length;
  chunks.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
        .slice(1)
        .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
        .join(
          '',
        )}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`,
    ),
  );
  return Buffer.concat(chunks);
}
function textPdf() {
  const content = example()
    .tokens.map((item) => `BT /F1 10 Tf 1 0 0 1 ${item.x} ${item.y} Tm (${item.text}) Tj ET`)
    .join('\n');
  return pdf([
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 820] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    ),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    Buffer.from(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`),
  ]);
}
test('real worker extracts a text PDF and rejects missing or disguised content', async () => {
  const result = await readVendorInvoice(textPdf());
  assert.equal(result.pageCount, 1);
  assert.equal(result.invoices[0].reading.method, 'text');
  assert.equal(result.invoices[0].subtotal, 1000000);
  assert.equal(result.invoices[0].invoiceNumber, 'INV-TEST-001');
  await assert.rejects(readVendorInvoice(), /Pilih invoice/);
  await assert.rejects(readVendorInvoice(Buffer.from('fake.pdf')), /Isi file tidak dikenali/);
});
test(
  'local OCR reads an actual raster invoice image and scanned PDF without inventing 11% tax',
  { timeout: 120000 },
  async () => {
    const canvas = createCanvas(1500, 1800);
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000';
    context.font = '32px Arial';
    [
      'Vendor: PT CONTOH VENDOR',
      'Invoice No: INV-SCAN-001',
      'Tanggal: 25 Nov 2026',
      'Payment Due: 25 Dec 2026',
      'Description: Pembelian alat operasional',
      'Subtotal: Rp 1.000.000',
      'VAT 11%: Rp 0',
      'Total: Rp 1.000.000',
      'A/C: 0012345678',
      'A/N: PT CONTOH VENDOR',
      'Bank: BCA',
    ].forEach((line, index) => context.fillText(line, 100, 120 + index * 85));
    const jpeg = canvas.toBuffer('image/jpeg');
    const content = 'q 600 0 0 720 0 0 cm /Im1 Do Q';
    const scanned = pdf([
      Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
      Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
      Buffer.from(
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 720] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>',
      ),
      Buffer.concat([
        Buffer.from(
          `<< /Type /XObject /Subtype /Image /Width 1500 /Height 1800 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
        ),
        jpeg,
        Buffer.from('\nendstream'),
      ]),
      Buffer.from(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`),
    ]);
    for (const data of [canvas.toBuffer('image/png'), scanned]) {
      const [invoice] = (await readVendorInvoice(data)).invoices;
      assert.equal(invoice.reading.method, 'ocr');
      assert.equal(invoice.invoiceNumber, 'INV-SCAN-001');
      assert.equal(invoice.subtotal, 1000000);
      assert.equal(invoice.tax, 0);
      assert.equal(invoice.paidTo.accountNumber, '0012345678');
      assert.ok(invoice.description.includes('Pembelian alat operasional'));
      assert.ok(invoice.reading.warnings.some((warning) => warning.includes('OCR')));
    }
  },
);

for (const sideBySide of [false, true])
  test(
    'multiple payment accounts retain bank/name/leading zeros (' +
      (sideBySide ? 'columns' : 'blocks') +
      ')',
    () => {
      const page = example();
      page.tokens = page.tokens.filter((t) => t.y > 510);
      const accounts = [
        ['BCA', '0012345678', 'PT CONTOH VENDOR'],
        ['MANDIRI', '0098765432', 'PT CONTOH VENDOR'],
      ];
      accounts.forEach(([bank, number, name], i) => {
        const x = sideBySide ? 30 + i * 300 : 30;
        const y = sideBySide ? 490 : 490 - i * 100;
        page.tokens.push(
          token('Bank: ' + bank, x, y),
          token('A/C: ' + number, x, y - 20),
          token('A/N: ' + name, x, y - 40),
        );
      });
      const [parsed] = parseVendorInvoices([page]);
      assert.deepEqual(
        parsed.paymentAccounts,
        accounts.map(([bank, accountNumber, name]) => ({ bank, accountNumber, name })),
      );
      assert.ok(parsed.reading.warnings.some((warning) => warning.includes('beberapa rekening')));
    },
  );
test('bank-last account blocks retain their individual bank and deduplicate continuation pages', () => {
  const page = example();
  page.tokens.push(
    token('A/C: 0098765432', 30, 420),
    token('A/N: PT CONTOH VENDOR', 30, 400),
    token('Bank: Mandiri', 30, 380),
  );
  const [parsed] = parseVendorInvoices([page]);
  assert.deepEqual(
    parsed.paymentAccounts?.map((account) => [account.bank, account.accountNumber]),
    [
      ['BCA', '0012345678'],
      ['MANDIRI', '0098765432'],
    ],
  );
});

test('multiple accounts of the same bank and inline bank choices remain separate', () => {
  for (const inline of [false, true]) {
    const page = example();
    page.tokens = page.tokens.filter((t) => t.y > 510);
    page.tokens.push(
      ...(inline
        ? [token('BCA 0012345678 / MANDIRI 0098765432', 30, 490)]
        : [
            token('Bank: BCA', 30, 490),
            token('A/C: 0012345678', 30, 470),
            token('Bank: BCA', 30, 450),
            token('A/C: 0098765432', 30, 430),
          ]),
    );
    const [parsed] = parseVendorInvoices([page]);
    assert.deepEqual(
      parsed.paymentAccounts?.map((account) => [account.bank, account.accountNumber]),
      [
        ['BCA', '0012345678'],
        [inline ? 'MANDIRI' : 'BCA', '0098765432'],
      ],
    );
  }
});

test('scanned TAGIHAN separates the issuer, service period, signature date and repeated rupiah total', () => {
  const page: PdfPage = {
    width: 600,
    extraction: 'ocr',
    confidence: 52,
    tokens: [
      token('TAGIHAN', 230, 530),
      token('PT. ETOS INDONUSA', 460, 530),
      token('ABC/12345.F/X1/2026', 200, 480),
      token('PT CUSTOMER', 10, 410),
      token('Rp, 555.000', 250, 410),
      token('01234567890123456', 430, 410),
      token('Service Pengendalian Serangga & Tikus Periode 01 November 2026', 20, 300),
      token('24 November 2026', 430, 90),
    ],
  };
  const read = (amount: string) =>
    parseVendorInvoices([{ ...page, tokens: [...page.tokens, token(amount, 510, 280)] }])[0];
  const invoice = read('Rp, 555.000');
  assert.equal(invoice.vendor, 'PT. ETOS INDONUSA');
  assert.equal(invoice.invoiceNumber, 'ABC/12345.F/XI/2026');
  assert.equal(invoice.date, '2026-11-24');
  assert.equal(invoice.dueDate, '');
  assert.equal(invoice.paidTo.accountNumber, '');
  assert.equal(invoice.description, 'Service Pengendalian Serangga & Tikus');
  assert.equal(invoice.subtotal, 555000);
  assert.ok(invoice.reading.warnings.some((w) => w.includes('PPN')));
  const mismatch = read('Rp, 556.000');
  assert.equal(mismatch.subtotal, 0);
  assert.ok(mismatch.reading.warnings.some((w) => w.includes('dicocokkan')));
});

test('adaptive OCR keeps one complete reading, flags disagreements and preserves separate invoices', () => {
  const draft = { ...example('INV-100'), extraction: 'ocr' as const, confidence: 51 };
  const alternative = { ...example('INV-101'), confidence: 91 };
  const [first, second] = parseVendorInvoices([
    {
      ...draft,
      alternatives: [{ confidence: 98, tokens: [token('CV EMPTY', 30, 700)] }, alternative],
    },
    example('INV-102'),
  ]);
  assert.equal(first.invoiceNumber, 'INV-101');
  assert.equal(first.reading.confidence, 91);
  assert.ok(
    first.reading.warnings.some(
      (w) => w.includes('berbeda') && w.includes('vendor') && w.includes('nomor invoice'),
    ),
  );
  assert.equal(second.invoiceNumber, 'INV-102');
  assert.deepEqual(second.reading.warnings, []);
  const [fallback] = parseVendorInvoices([
    { ...draft, alternatives: [{ confidence: 99, tokens: [token('Total: Rp 999.000', 30, 400)] }] },
  ]);
  assert.equal(fallback.invoiceNumber, 'INV-100');
  assert.equal(fallback.subtotal, 1000000);
  assert.ok(fallback.reading.warnings.some((w) => w.includes('nominal') && w.includes('berbeda')));
});

test('OCR accepts an issuer next to the heading and fields separated by wide gaps', () => {
  const [invoice] = parseVendorInvoices([
    {
      width: 600,
      extraction: 'ocr',
      confidence: 90,
      tokens: [
        token('INVOICE', 10, 700),
        token('CV BERKAH', 435, 700),
        token('No. Faktur:', 20, 640),
        token('BK-275', 185, 640),
        token('Tanggal:', 20, 610),
        token('12 Mei 2026', 185, 610),
        token('Keterangan', 30, 500),
        token('Nilai', 455, 500),
        token('Sewa kantor', 30, 465),
        token('800.000', 455, 465),
        token('Total:', 30, 410),
        token('Rp 800.000', 455, 410),
      ],
    },
  ]);
  assert.equal(invoice.vendor, 'CV BERKAH');
  assert.equal(invoice.invoiceNumber, 'BK-275');
  assert.equal(invoice.date, '2026-05-12');
  assert.equal(invoice.description, 'Sewa kantor');
  assert.equal(invoice.subtotal, 800000);
});

test(
  'low contrast, noisy, tilted scans from another vendor are recoverable',
  { timeout: 120000 },
  async () => {
    const canvas = createCanvas(900, 740);
    const g = canvas.getContext('2d');
    g.fillStyle = '#eee';
    g.fillRect(0, 0, 900, 740);
    g.fillStyle = 'rgb(192,192,192)';
    g.font = '24px Arial';
    g.translate(450, 370);
    g.rotate((-4 * Math.PI) / 180);
    g.translate(-450, -370);
    [
      'CV ALFA SENTOSA',
      'Invoice No: INV-7788',
      'Tanggal: 14 Desember 2026',
      'Jatuh tempo: 25 Desember 2026',
      'Deskripsi: Sewa ruang',
      'Subtotal: Rp 500.000',
      'PPN: Rp 55.000',
      'Total: Rp 555.000',
    ].forEach((line, index) => g.fillText(line, 80, 90 + index * 70));
    const image = g.getImageData(0, 0, 900, 740);
    let seed = 37;
    for (let i = 0; i < image.data.length; i += 4) {
      seed = (seed * 16807) % 2147483647;
      const noise = 45 * (seed / 2147483647 - 0.5);
      for (let k = 0; k < 3; k++) image.data[i + k] += noise;
    }
    g.putImageData(image, 0, 0);
    const [invoice] = (await readVendorInvoice(canvas.toBuffer('image/png'))).invoices;
    assert.equal(invoice.vendor, 'CV ALFA SENTOSA');
    assert.equal(invoice.invoiceNumber, 'INV-7788');
    assert.equal(invoice.date, '2026-12-14');
    assert.equal(invoice.subtotal, 500000);
    assert.equal(invoice.tax, 55000);
    assert.equal(invoice.description, 'Sewa ruang');
  },
);

test('clear scans stay on the fast path, missing or unreliable digits trigger a retry', async () => {
  const { needsRetry } = await import('../scripts/vendor-scan.mjs');
  const tokens = 'Invoice No: INV-2026 Tanggal: 14 Desember 2026 Total: Rp 500.000'
    .split(' ')
    .map((text) => ({ text, confidence: 95 }));
  assert.equal(needsRetry({ tokens, confidence: 95 }), false);
  assert.equal(needsRetry({ tokens: [], confidence: 95 }), true);
  assert.equal(needsRetry({ tokens: tokens.slice(0, 7), confidence: 95 }), true);
  assert.equal(
    needsRetry({
      tokens: tokens.map((t) => ({ ...t, confidence: /\d/.test(t.text) ? 30 : 95 })),
      confidence: 87,
    }),
    true,
  );
});

test('printed totals that reconcile outrank a conflicting nominal with higher OCR confidence', () => {
  const original = example();
  const [invoice] = parseVendorInvoices([
    {
      ...original,
      extraction: 'ocr',
      confidence: 80,
      tokens: original.tokens.map((t) =>
        t.text === 'Total: Rp 1.000.000' ? { ...t, text: 'Total: Rp 7.000.000' } : t,
      ),
      alternatives: [{ tokens: original.tokens, confidence: 64 }],
    },
  ]);
  assert.equal(invoice.subtotal, 1000000);
  assert.equal(invoice.reading.confidence, 64);
  assert.ok(invoice.reading.warnings.some((w) => w.includes('berbeda') && w.includes('nominal')));
});
