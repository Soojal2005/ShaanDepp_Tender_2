import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessFields } from '../src/services/enrichment/sanity.js';

const money = (rupees) => ({ rupees, unit: 'rupees', label: 'x', snippet: 'x' });

test('fills a plausible value / EMD pair', () => {
  const { decisions, issues } = assessFields({
    estimatedValue: money(1_50_00_000), emdAmount: money(3_00_000), tenderFee: money(5_000),
  });
  assert.deepEqual(decisions, { estimatedValue: 'fill', emdAmount: 'fill', tenderFee: 'fill' });
  assert.deepEqual(issues, []);
});

test('holds back a figure outside its plausible range', () => {
  const { decisions } = assessFields({ estimatedValue: money(5_000), emdAmount: null, tenderFee: null });
  assert.equal(decisions.estimatedValue, 'review');
});

test('holds back an EMD that is an implausible share of the value', () => {
  // Half the contract as "earnest money" is not an EMD; something was misread.
  const { decisions } = assessFields({
    estimatedValue: money(1_00_00_000), emdAmount: money(50_00_000), tenderFee: null,
  });
  assert.equal(decisions.emdAmount, 'review');
});

test('a rejected estimated value is not used to judge the EMD beside it', () => {
  // The value read as 2,000 fails its own bounds. Before, it was still used as
  // the yardstick for the EMD -- 50,000 against 2,000 looked like 2500% and the
  // EMD was thrown away too, so one bad read cost both numbers. The listing's
  // own value is the fallback; with none, the EMD stands on its absolute bounds.
  const { decisions } = assessFields({
    estimatedValue: money(2_000), emdAmount: money(50_000), tenderFee: null,
  });
  assert.equal(decisions.estimatedValue, 'review');
  assert.equal(decisions.emdAmount, 'fill');
});

test('accepts an EMD capped low against a very large estimate', () => {
  // Departments cap the EMD on big tenders in absolute terms, so a genuine
  // 5 lakh EMD on a 500 crore estimate is 0.01% -- under the 0.1% ratio floor,
  // but a real figure. The floor is the lesser of 0.1% and Rs 20,000.
  const { decisions, issues } = assessFields({
    estimatedValue: money(500_00_00_000), emdAmount: money(5_00_000), tenderFee: null,
  });
  assert.equal(decisions.emdAmount, 'fill', issues.join('; '));
});

test('still holds back a tender fee read as the EMD', () => {
  // Rs 500 against a 1 crore estimate is the document fee picked up by mistake:
  // below both 0.1% of the value and the absolute floor.
  const { decisions } = assessFields({
    estimatedValue: money(1_00_00_000), emdAmount: money(500), tenderFee: null,
  });
  assert.equal(decisions.emdAmount, 'review');
});

test('cross-checks against the value the listing already had', () => {
  const { decisions } = assessFields(
    { estimatedValue: null, emdAmount: money(50_00_000), tenderFee: null },
    { knownEstimatedValue: 1_00_00_000 },
  );
  assert.equal(decisions.emdAmount, 'review');
});

test('decides nothing about a field that was not extracted', () => {
  const { decisions, issues } = assessFields({ estimatedValue: null, emdAmount: null, tenderFee: null });
  assert.deepEqual(decisions, {});
  assert.deepEqual(issues, []);
});
