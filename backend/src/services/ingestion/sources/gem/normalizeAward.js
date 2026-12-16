/**
 * Turns a GeM awarded bid (from createGemResultsClient → mapGemDoc) into the
 * award record shape `upsertAward` stores, so it feeds the same Results &
 * Analytics pipeline as GePNIC AOC and Tenderbook results.
 *
 * What the public listing gives us:
 *   bidNumber, items, ministry, department, startDate, endDate, procurement type
 *
 * What it does NOT give (login/captcha gated):
 *   winner name, awarded value, bidders, work-order ref
 *
 * Those stay NULL — the project rule: a figure the portal did not publish is
 * never guessed. This still gives analytics: "Department X awarded N bids for
 * category Y in period Z", which is exactly what the forecast/analytics
 * dashboards need for trend detection and market signals.
 */
import { cleanText, checksumOf } from '../../normalize.js';
import { gemDate, inferGemState } from './normalize.js';

const TITLE_MAX = 300;

function shortTitle(text) {
  if (!text || text.length <= TITLE_MAX) return text;
  const cut = text.slice(0, TITLE_MAX);
  const at = Math.max(cut.lastIndexOf(','), cut.lastIndexOf(' '));
  return `${(at > TITLE_MAX * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;]+$/, '')}…`;
}

/**
 * @param {object} bid a bid from createGemResultsClient().results() (mapGemDoc shape)
 * @returns {{ record: object, problems: string[] }}
 */
export function normalizeGemAward(bid) {
  const problems = [];
  const bidNumber = cleanText(bid.bidNumber);
  if (!bidNumber) problems.push('missing bid number');
  const items = cleanText(bid.items);
  const title = shortTitle(items) ?? (bidNumber ? `GeM awarded bid ${bidNumber}` : null);
  if (!title) problems.push('missing title');

  const department = cleanText(bid.department) ?? cleanText(bid.ministry);
  const state = inferGemState({ ministry: cleanText(bid.ministry), department: cleanText(bid.department) });
  const endDate = gemDate(bid.endDate);

  return {
    problems,
    record: {
      sourceId: bidNumber,
      tenderRef: bidNumber,
      sourceTenderRef: cleanText(bid.bidId),
      title,
      department,
      category: bid.procurement === 'Goods' ? 'Goods & Equipment'
        : bid.procurement === 'Services' ? 'Services' : null,
      state,
      city: null,
      estimatedValue: null,
      awardedValue: null,
      winnerName: null,
      l1Amount: null,
      l2BidderName: null,
      l2Amount: null,
      rateStatus: 'not_published',
      itemName: items,
      unit: null,
      unitRate: null,
      bidderCount: null,
      qualifiedCount: null,
      // endDate is the bid CLOSING date, not the award date. The actual
      // award date is login-gated on GeM and not available publicly.
      awardDate: null,
      workOrderRef: null,
      sourcePortal: 'gem',
      bidders: [],
      checksum: checksumOf(bid),
    },
  };
}
