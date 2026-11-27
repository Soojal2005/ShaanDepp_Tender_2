/**
 * The bill of quantities.
 *
 * `tender_boq_items` had never held a row for a crawled tender, so every BOQ
 * tab was empty under the words "No bill of quantities was published for this
 * tender" -- which was false for the 885 tenders whose department HAD published
 * a BOQ_*.xls we could only see the name of.
 *
 * Two readers, and the rule for both is the same: never invent a line. A sheet
 * whose columns cannot be identified yields nothing, because a positional guess
 * would put numbers in the quantity column that nobody published.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import { boqTextFrom, extractGemBoq, isBoqDocument, itemsFromGrid, parseBoqSpreadsheet } from '../src/services/enrichment/boq.js';

// A GeM bid document's text layer, bilingual the way the real one is: the Hindi
// half arrives as mojibake and a value ends where the next Hindi run begins.
const GEM_GOODS = [
  '\u0001बड सं?या / Bid Number : GEM/2026/B/8153983',
  'कुल कुल मा0ा मा0ा /Total Quantity 11500',
  'व\'तु व\'तु (ेणी (ेणी /Item Category Stable Bleaching Powder for Household and Industrial use',
  'GeMARPTS म* म* खोजी खोजी गई गई -\'.ं/स / Searched Strings used in GeMARPTS',
].join(' ');

const GEM_SERVICE = [
  '\u0001बड सं?या / Bid Number : GEM/2026/B/8290906',
  'व\'तु व\'तु (ेणी (ेणी /Item Category Security Manpower Service (Version 2.0) - South Central',
  'अनुबंध अनुबंध अविध अविध /Contract Period 2 Year(s) एमएसएमई एमएसएमई',
].join(' ');

test('reads the item and quantity a GeM goods bid states', () => {
  const boq = extractGemBoq(GEM_GOODS);
  assert.equal(boq.items.length, 1);
  assert.equal(boq.items[0].name, 'Stable Bleaching Powder for Household and Industrial use');
  assert.equal(boq.items[0].quantity, 11500);
  assert.match(boq.text, /Quantity: 11500/);
});

test('a services bid carries a contract period instead of a quantity', () => {
  const boq = extractGemBoq(GEM_SERVICE);
  assert.equal(boq.items[0].name, 'Security Manpower Service (Version 2.0) - South Central');
  assert.equal(boq.items[0].quantity, null);
  assert.equal(boq.items[0].unit, '2 Year(s)');
  assert.match(boq.text, /Contract period: 2 Year\(s\)/);
});

test('the item name stops at the portal\'s own search marker, not mid-sentence', () => {
  // "GeMARPTS" follows the category on goods bids and is not part of the item.
  assert.ok(!extractGemBoq(GEM_GOODS).items[0].name.includes('GeMARPTS'));
});

test('a document with no item category yields nothing rather than a blank line', () => {
  const boq = extractGemBoq('Bid Number : GEM/2026/B/1 Total Quantity 5');
  assert.deepEqual(boq.items, []);
  assert.equal(boq.text, null);
});

test('the policy boilerplate about "total quantity" is not read as a quantity', () => {
  const text = `${GEM_SERVICE} The buyers are advised to refer the OM for compliance of Public Procurement Policy for total quantity.`;
  assert.equal(extractGemBoq(text).items[0].quantity, null);
});

test('ignores empty and non-string input', () => {
  for (const bad of ['', null, undefined, 42]) {
    assert.deepEqual(extractGemBoq(bad), { items: [], text: null });
  }
});

// --- which document is the BOQ ----------------------------------------------

test('recognises a BOQ document by the name or type the portal gave it', () => {
  for (const doc of [
    { name: 'BOQ_344823.xls', doc_type: 'BOQ' },
    { name: 'sheet.xls', doc_type: 'Bill of quantity' },
    { name: 'Price Bid (BOQ).xls' },
    { name: 'Schedule of Rates.xlsx' },
  ]) assert.equal(isBoqDocument(doc), true, `${doc.name} should be a BOQ`);

  for (const doc of [
    { name: 'Tendernotice_1.pdf', doc_type: 'NIT' },
    { name: 'NIT.pdf', doc_type: 'Tender Documents' },
    {},
  ]) assert.equal(isBoqDocument(doc), false, `${doc.name} should not be a BOQ`);
});

// --- reading a sheet ---------------------------------------------------------

test('finds the header row below the sheet\'s title rows', () => {
  const items = itemsFromGrid([
    ['Bill of Quantities'],
    ['Name of work: Construction of RCC drain'],
    [],
    ['S.No', 'Description of Item', 'Qty', 'Unit', 'Rate', 'Amount'],
    ['1', 'Earthwork in excavation', '120.5', 'cum', '250', '30125'],
    ['2', 'RCC M25 including shuttering', '45', 'cum', '6500', '292500'],
    ['', 'Total', '', '', '', '322625'],
  ]);
  assert.equal(items.length, 2, 'the totals row is not a line item');
  assert.deepEqual(items[0], { code: '1', name: 'Earthwork in excavation', quantity: 120.5, unit: 'cum', rate: 250, total: 30125 });
  assert.equal(items[1].quantity, 45);
});

test('yields nothing when the columns cannot be identified', () => {
  assert.deepEqual(itemsFromGrid([['a', 'b', 'c'], ['1', '2', '3']]), []);
  assert.deepEqual(itemsFromGrid([]), []);
});

test('reads an HTML table served with an .xls name, which NIC portals do often', async () => {
  const html = Buffer.from(`<html><body><table>
    <tr><th>Sl. No.</th><th>Item Description</th><th>Quantity</th><th>Units</th><th>Estimated Rate</th></tr>
    <tr><td>1</td><td>Supply of ductile iron pipes</td><td>300</td><td>metre</td><td>1,250.50</td></tr>
  </table></body></html>`, 'utf8');
  const parsed = await parseBoqSpreadsheet(html);
  assert.equal(parsed.format, 'html');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].name, 'Supply of ductile iron pipes');
  assert.equal(parsed.items[0].quantity, 300);
  assert.equal(parsed.items[0].rate, 1250.5);
});

test('reads a real .xlsx workbook', async () => {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('BOQ');
  sheet.addRow(['Price Schedule']);
  sheet.addRow(['Item No', 'Description', 'Quantity', 'Unit', 'Rate']);
  sheet.addRow([1, 'Bitumen VG-30', 25, 'MT', 48000]);
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  const parsed = await parseBoqSpreadsheet(buffer);
  assert.equal(parsed.format, 'xlsx');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].name, 'Bitumen VG-30');
  assert.equal(parsed.items[0].quantity, 25);
});

test('reads a CSV', async () => {
  const csv = Buffer.from('S.No,Item Description,Qty,Unit\n1,"Cement, OPC 53 grade",500,bag\n', 'utf8');
  const parsed = await parseBoqSpreadsheet(csv);
  assert.equal(parsed.format, 'csv');
  assert.equal(parsed.items[0].name, 'Cement, OPC 53 grade', 'a quoted comma is not a column break');
  assert.equal(parsed.items[0].quantity, 500);
});

test('says why a legacy .xls produced nothing, instead of guessing at it', async () => {
  // D0CF11E0A1B11AE1 is the compound-file header of a genuine BIFF .xls.
  const biff = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600)]);
  const parsed = await parseBoqSpreadsheet(biff);
  assert.equal(parsed.format, 'xls');
  assert.deepEqual(parsed.items, []);
  assert.match(parsed.reason, /BIFF/);
});

test('handles an empty or unrecognised file without throwing', async () => {
  assert.equal((await parseBoqSpreadsheet(Buffer.alloc(0))).format, 'empty');
  assert.equal((await parseBoqSpreadsheet(Buffer.from('\u0000\u0001\u0002binary', 'latin1'))).items.length, 0);
});

test('boqTextFrom makes one searchable line and nothing from nothing', () => {
  assert.equal(boqTextFrom([]), null);
  assert.equal(boqTextFrom(null), null);
  assert.equal(
    boqTextFrom([{ code: '1', name: 'Earthwork', quantity: 120.5, unit: 'cum' }, { name: 'RCC M25', quantity: 45, unit: 'cum' }]),
    '1 Earthwork 120.5 cum | RCC M25 45 cum'
  );
});

// --- a schedule of quantities printed inside the document -------------------
// A BOQ table loses its structure in a PDF text layer; what survives is a run
// of lines reading "serial, description, unit, quantity, rate". Reading those
// is only safe with guards, because a wrong quantity in front of a bidder is
// worse than an empty tab.
import { extractScheduleBoq } from '../src/services/enrichment/boq.js';

const SCHEDULE = `
SCHEDULE OF QUANTITIES
1 Earthwork in excavation for foundations cum 120.50 250.00 30125.00
2 PCC 1:4:8 with 40mm graded aggregate cum 18.00 4500.00 81000.00
3 Supply and laying of DI pipes K-9 class rmt 300 1250.50 375150.00
4 Providing and fixing MS railing kg 850 95.00 80750.00
Total 567025.00
`;

test('reads a schedule of quantities out of the document text', () => {
  const boq = extractScheduleBoq(SCHEDULE);
  assert.equal(boq.items.length, 4);
  assert.equal(boq.items[0].name, 'Earthwork in excavation for foundations');
  assert.equal(boq.items[0].unit, 'cum');
  assert.equal(boq.items[0].quantity, 120.5);
  assert.equal(boq.items[0].rate, 250);
  assert.equal(boq.items[2].unit, 'rmt');
  assert.equal(boq.items[2].quantity, 300);
  assert.match(boq.text, /Earthwork in excavation/);
});

test('needs a run of numbered rows, so stray lines cannot become a BOQ', () => {
  // One plausible line in a 200-page document is noise, not a schedule.
  const stray = 'The contractor shall supply 1 water tanker nos 5 2500.00 as directed.';
  assert.deepEqual(extractScheduleBoq(stray).items, []);
  // Two is still not a schedule.
  assert.deepEqual(extractScheduleBoq('1 Cement bag 50 400.00\n2 Sand cum 10 1200.00').items, []);
});

test('requires a real unit of measure, not any short word', () => {
  const notUnits = `
1 Payment shall be made within and days 30 100.00
2 The bidder must submit the form in duplicate 2 200.00
3 Works executed shall be measured jointly 5 300.00
`;
  assert.deepEqual(extractScheduleBoq(notUnits).items, []);
});

test('ignores a row whose description is mostly digits', () => {
  const digits = `
1 2026-27/NIT/118/2026 nos 5 100.00
2 2026-27/NIT/119/2026 nos 6 100.00
3 2026-27/NIT/120/2026 nos 7 100.00
`;
  assert.deepEqual(extractScheduleBoq(digits).items, []);
});

test('ignores empty and non-string input', () => {
  for (const bad of ['', null, undefined, 3]) {
    assert.deepEqual(extractScheduleBoq(bad), { items: [], text: null });
  }
});
