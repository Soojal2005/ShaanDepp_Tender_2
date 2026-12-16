/**
 * Turns a scraped CPPP tender (see cppp.js) into the same normalized record the
 * rest of the pipeline stores, so upsertTender() handles it identically to a
 * vendor-API tender.
 *
 * The project rule holds here too: a figure the portal did not publish stays
 * NULL. It is never defaulted to 0.
 */
import {
  checksumOf,
  cleanText,
  statusFrom,
  titleCase,
  toDate,
  toFee,
  toMoney,
} from '../../normalize.js';

const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * Parse the date formats CPPP shows, interpreted as India Standard Time:
 *   "25-Nov-2026 03:00 PM", "25/11/2026 15:00", "25-11-2026".
 * Unparseable or implausible values become null (validated via toDate).
 */
export function toCpppDate(value) {
  const str = cleanText(value);
  if (!str) return null;
  const m = str.match(
    /(\d{1,2})[-/ ]([A-Za-z]{3,}|\d{1,2})[-/ ](\d{4})(?:[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?)?/
  );
  if (!m) return null;
  const day = Number(m[1]);
  const monthRaw = m[2];
  const year = Number(m[3]);
  const month = /^\d+$/.test(monthRaw) ? Number(monthRaw) - 1 : MONTHS[monthRaw.slice(0, 3).toLowerCase()];
  if (month === undefined || Number.isNaN(month)) return null;

  let hour = m[4] ? Number(m[4]) : 0;
  const minute = m[5] ? Number(m[5]) : 0;
  const second = m[6] ? Number(m[6]) : 0;
  const ampm = m[7]?.toLowerCase();
  if (ampm === 'pm' && hour < 12) hour += 12;
  if (ampm === 'am' && hour === 12) hour = 0;

  const pad = (n) => String(n).padStart(2, '0');
  // +05:30 = IST; toDate validates the year range and rejects nonsense.
  return toDate(`${year}-${pad(month + 1)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}+05:30`);
}

/** First segment of a CPPP "Org||Sub-org||Office" chain, tidied for master matching. */
function departmentFrom(chain) {
  const text = cleanText(chain);
  if (!text) return null;
  return cleanText(text.split(/\|\||›|>|\/\//)[0]);
}

/**
 * The procurement type the alert / search "tender type" filter targets:
 * Works / Goods / Services. On the GePNIC network this lives in the "Tender
 * Category" field (`dto.category`); the portal's own "Tender Type" field holds
 * the bidding mode (Open / Limited / Global), which no filter uses. Storing the
 * bidding mode in `tender_type` meant a subscriber who picked "Works" matched
 * zero tenders (see BUG-REPORT #1). This is the single mapping that keeps
 * `tender_type` to the same Works/Goods/Services vocabulary GeM already uses, so
 * the filter works across every source.
 *
 * Case-insensitive, and falls back to the other field so a portal that labels
 * the columns differently still lands the right value. Anything that is not one
 * of the three procurement types stays NULL rather than leaking a bidding mode
 * back into the column.
 */
const PROCUREMENT_TYPES = { works: 'Works', goods: 'Goods', services: 'Services' };
function procurementType(dto) {
  for (const raw of [dto.category, dto.tenderType]) {
    const key = cleanText(raw)?.toLowerCase();
    if (key && PROCUREMENT_TYPES[key]) return PROCUREMENT_TYPES[key];
  }
  return null;
}

/**
 * @param {object} dto a row from createCpppClient().tenders()
 * @returns {{ record: object, problems: string[] }}
 */
export function normalizeCpppTender(dto) {
  const problems = [];
  const sourceId = cleanText(dto.tenderId ?? dto.refNo);
  const title =
    cleanText(dto.title ?? dto.workDescription) ??
    (cleanText(dto.refNo) ? `Tender ${cleanText(dto.refNo)}` : null);
  if (!sourceId) problems.push('missing tender id');
  if (!title) problems.push('missing title');

  const deadline = toCpppDate(dto.closingDate);
  const emd = toMoney(dto.emdAmount);
  // Documents are kept even when they carry no url. On the GePNIC network the
  // file itself needs a bidder login and a DSC, but the portal publishes the
  // name, kind and size, and showing that is far better than telling the user
  // nothing was listed. A null url is exactly what makes the dossier present
  // them as listed-on-the-portal rather than offering a download.
  const documents = (Array.isArray(dto.documents) ? dto.documents : [])
    .map((d) => ({
      name: cleanText(d.name) ?? 'Tender document',
      type: cleanText(d.type) ?? 'Tender Document',
      externalId: cleanText(d.externalId),
      sizeLabel: cleanText(d.sizeLabel),
      url: /^https?:\/\//i.test(d.url ?? '') ? d.url : null,
    }))
    .filter((d) => d.name);

  const city = cleanText(dto.location);

  return {
    problems,
    record: {
      ...baseRecord(dto, { sourceId, title, deadline, emd, documents, city }),
      ...termsFrom(dto),
      checksum: checksumOf(dto),
    },
  };
}

/**
 * Turn a scraped GePNIC Award-of-Contract row (see aoc.js) into the same award
 * record `upsertAward` stores, so a crawled result is handled identically to a
 * vendor-API or Excel result and shows up on the Results page unchanged.
 *
 * The project rule holds: a figure the portal did not publish stays NULL. L1 is
 * the awarded bidder — identified by the row's "awarded to" name when given,
 * else the rank-1 bidder from the bidders table — never guessed from the lowest
 * amount alone.
 *
 * @param {object} dto a row from parseAocListPage, optionally merged with parseAocDetail
 * @returns {{ record: object, problems: string[] }}
 */
export function normalizeCpppAward(dto) {
  const problems = [];
  const sourceId = cleanText(dto.tenderId ?? dto.refNo);
  const title = cleanText(dto.title ?? dto.workDescription)
    ?? (cleanText(dto.refNo) ? `Tender ${cleanText(dto.refNo)}` : null);
  if (!sourceId) problems.push('missing tender id');
  if (!title) problems.push('missing title');

  const awardedName = cleanText(dto.awardedTo);
  const awardedKey = awardedName ? awardedName.toLowerCase() : null;

  const bidders = (Array.isArray(dto.bidders) ? dto.bidders : [])
    .map((b) => {
      const name = cleanText(b.name);
      const amount = toMoney(b.amount ?? b.amountText);
      const rank = Number.isInteger(b.rank) && b.rank > 0 ? b.rank : null;
      return {
        name,
        amount,
        rank,
        technicallyQualified: b.technicallyQualified === true ? true : b.technicallyQualified === false ? false : null,
        // L1 = the awarded bidder: a name match with "awarded to" wins; else rank 1.
        isL1: Boolean((awardedKey && name && name.toLowerCase() === awardedKey) || rank === 1),
      };
    })
    .filter((b) => b.name);

  const l1 = bidders.find((b) => b.isL1) ?? null;
  const l2 = bidders.filter((b) => !b.isL1 && b.rank === 2)[0] ?? null;
  const l1Amount = l1?.amount ?? null;
  const awardedValue = toMoney(dto.contractValue) ?? l1Amount;
  const winnerName = awardedName ?? l1?.name ?? null;

  return {
    problems,
    record: {
      sourceId,
      tenderRef: cleanText(dto.refNo ?? dto.tenderId),
      sourceTenderRef: cleanText(dto.tenderId),
      title,
      department: departmentFrom(dto.organisationChain),
      category: cleanText(dto.category),
      state: cleanText(dto.state),
      city: cleanText(dto.city) ? titleCase(cleanText(dto.city)) : null,
      estimatedValue: toMoney(dto.estimatedValue ?? dto.tenderValue),
      awardedValue,
      winnerName,
      l1Amount: l1Amount ?? (winnerName && awardedValue ? awardedValue : null),
      l2BidderName: l2?.name ?? null,
      l2Amount: l2?.amount ?? null,
      rateStatus: (awardedValue ?? l1Amount) ? 'present' : 'not_published',
      itemName: null,
      unit: null,
      unitRate: null,
      bidderCount: bidders.length || null,
      qualifiedCount: bidders.length ? bidders.filter((b) => b.technicallyQualified === true).length : null,
      awardDate: toCpppDate(dto.awardDate ?? dto.contractDate),
      workOrderRef: cleanText(dto.workOrderRef),
      sourcePortal: cleanText(dto.sourcePortal),
      completionPeriodDays: Number.isInteger(dto.completionPeriodDays) && dto.completionPeriodDays > 0
        ? dto.completionPeriodDays : null,
      bidders,
      checksum: checksumOf(dto),
    },
  };
}

/**
 * Compose the three term columns GePNIC's public detail page can actually
 * answer, as short "Label: value" lines (the dossier renders them pre-wrapped).
 *
 * Only the detail page is public on the GePNIC network — the NIT/BOQ files
 * themselves need a registered-bidder login and a DSC — so these rows are the
 * honest limit of what we can state. A column no row answered stays NULL so the
 * dossier can say where the detail really lives instead of implying the
 * department withheld it. `penaltyTerms` is always NULL here: GePNIC publishes
 * no penalty or liquidated-damages row outside the tender document.
 */
function termsFrom(dto) {
  const lines = (pairs) => {
    const kept = pairs
      .map(([label, raw]) => [label, cleanText(raw)])
      .filter(([, v]) => v && !/^(?:na|n\/a|nil|none|not applicable)$/i.test(v));
    return kept.length ? kept.map(([label, v]) => `${label}: ${v}`).join('\n') : null;
  };

  return {
    eligibilitySummary: lines([
      ['Pre-qualification', dto.preQualification],
      ['Tenderer class', dto.tendererClass],
      // What the bidder actually has to put in each envelope. The portal
      // publishes this as its "Covers Information" table.
      ['Documents to submit', coverList(dto.covers)],
    ]),
    paymentTerms: lines([
      ['Payment mode', dto.paymentMode],
      ['Tender fee payable to', dto.feePayableTo],
      ['Tender fee payable at', dto.feePayableAt],
      ['Tender fee exemption allowed', dto.feeExemption],
      ['EMD type', dto.emdFeeType],
      ['EMD percentage', dto.emdPercentage],
      ['EMD payable to', dto.emdPayableTo],
      ['EMD payable at', dto.emdPayableAt],
      ['EMD exemption allowed', dto.emdExemption],
      ['Accepted payment instruments', joinList(dto.paymentInstruments)],
    ]),
    deliveryTerms: lines([
      ['Period of work (days)', dto.periodOfWork],
      ['Bid validity (days)', dto.bidValidity],
      ['Form of contract', dto.formOfContract],
      ['Contract type', dto.contractType],
      ['Bid opening place', dto.bidOpeningPlace],
      // nProcure and Vupadhi publish how bids are compared; GePNIC does not.
      ['Evaluation type', dto.evaluationType],
      ['Document download / sale window', dateRange(dto.docSaleStart, dto.docSaleEnd)],
      ['Clarification window', dateRange(dto.clarificationStart, dto.clarificationEnd)],
      ['Bid submission opens', dto.bidSubmissionStart],
      ['Number of covers', dto.noOfCovers],
      ['Bid withdrawal allowed', dto.withdrawalAllowed],
    ]),
    penaltyTerms: null,
  };
}

/** The listing/detail fields that are not terms. */
function baseRecord(dto, { sourceId, title, deadline, emd, documents, city }) {
  return {
    sourceId,
    sourceUrl: /^https?:\/\//i.test(dto.detailUrl ?? '') ? dto.detailUrl : null,
    tenderNo: cleanText(dto.refNo ?? dto.tenderId),
    title,
    description: cleanText(dto.workDescription ?? dto.title),
    department: departmentFrom(dto.organisationChain),
    category: cleanText(dto.category),
    state: cleanText(dto.state),
    city: city ? titleCase(city) : null,
    orgType: null,
    // Works / Goods / Services (not the Open/Limited bidding mode) — see procurementType.
    tenderType: procurementType(dto),
    estimatedValue: toMoney(dto.tenderValue),
    emdAmount: emd,
    emdStatus: emd ? 'present' : 'not_published',
    tenderFee: toFee(dto.tenderFee),
    publishDate: toCpppDate(dto.publishedDate),
    prebidDate: toCpppDate(dto.prebidDate),
    submissionDeadline: deadline,
    openingDate: toCpppDate(dto.openingDate),
    status: statusFrom(dto.rawStatus ?? null, deadline),
    hasBoq: false,
    hasDocuments: documents.length > 0,
    boqItems: [],
    boqText: null,
    documents,
    corrigenda: corrigendaFrom(dto.corrigenda),
    workItemId: cleanText(dto.workItemId) ?? null,
    listingOnly: dto.listingOnly === true,
  };
}

/** Portals write dates as "10-Dec-2026 11:00 AM"; toCpppDate reads that and validates the year. */
const corrDate = (value) => toCpppDate(value) ?? toDate(value);

/**
 * Normalise one corrigendum into the stored shape. Pure.
 *
 * `subject` is the only field required, because it is the only one every portal
 * provides -- GePNIC's home-page table has no corrigendum number and no issue
 * date. Returns null when there is no subject to store, so a blank row from a
 * layout change is dropped rather than written as an empty corrigendum.
 *
 * @param {{number?:string, subject?:string, issueDate?:string|Date,
 *          revisedClosingDate?:string|Date, revisedOpeningDate?:string|Date,
 *          sourceUrl?:string}} input
 */
export function normalizeCorrigendum(input = {}) {
  // "1. AMENDMENT XV AND EXTENSION OF BID DUE DATE" -- the leading number is
  // the row's position in the portal's own list, not part of the subject, and
  // it changes every 15 minutes as the list rolls over. Left in, it would make
  // the same corrigendum look new on every crawl.
  const subject = cleanText(String(input.subject ?? '').replace(/^\s*\d{1,3}\s*[.)]\s*/, ''));
  if (!subject) return null;
  const number = cleanText(input.number) || null;
  return {
    number: number ? number.slice(0, 120) : null,
    subject: subject.slice(0, 500),
    issueDate: corrDate(input.issueDate),
    revisedClosingDate: corrDate(input.revisedClosingDate),
    revisedOpeningDate: corrDate(input.revisedOpeningDate),
    sourceUrl: cleanText(input.sourceUrl) || null,
    // The amendment letter itself, where the portal publishes one (POWERGRID
    // serves it from /Files/ with no login). Served through our own proxy, like
    // tender documents, so the portal URL is never handed to the browser.
    documents: (input.documents ?? [])
      .map((d) => ({ name: cleanText(d.name), url: cleanText(d.url) || null }))
      .filter((d) => d.name),
  };
}

/**
 * The corrigenda a listing row carried, in the stored shape.
 *
 * Portals differ in what they name a corrigendum. POWERGRID gives a number and
 * an issue date in the listing and, from the corrigendum's own page, the
 * amendment letter and remarks; nProcure and Vupadhi mark the tender and give
 * revised dates. The subject is whichever of those actually describes the
 * amendment, and a plain "Corrigendum <number>" only when nothing else does --
 * never a date or a figure dressed up as a description.
 */
function corrigendaFrom(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const out = [];
  for (const c of list) {
    // "Letter_of_Extension-II.pdf" -> "Letter of Extension-II": the portal's
    // file name is the only description it publishes, so it is worth reading.
    const fromFile = cleanText(c?.documents?.[0]?.name)
      ?.replace(/\.[a-z0-9]{2,5}$/i, '')
      .replace(/[_+]+/g, ' ')
      .trim();
    // The letter's name beats the portal's remarks: POWERGRID's remarks field
    // is boilerplate pointing at a different portal ("PRANIT portal ... RFx:
    // 5002005842"), while the file is named for what the amendment does.
    const subject = cleanText(c?.subject) || fromFile || cleanText(c?.remarks)
      || (c?.number ? `Corrigendum ${cleanText(c.number)}` : null);
    const normalised = normalizeCorrigendum({ ...c, subject });
    if (normalised) out.push(normalised);
  }
  return out;
}

/** "1. Fee/PreQual/Technical: EMD" style list of what each cover must contain. */
function coverList(covers) {
  if (!Array.isArray(covers) || !covers.length) return null;
  const seen = new Set();
  const parts = [];
  for (const c of covers) {
    const requirement = cleanText(c?.requirement);
    if (!requirement || seen.has(requirement)) continue;
    seen.add(requirement);
    const type = cleanText(c?.coverType);
    parts.push(type ? `${requirement} (${type})` : requirement);
  }
  return parts.length ? parts.join('; ') : null;
}

/** A short comma list from an array of strings, or null. */
function joinList(values) {
  if (!Array.isArray(values)) return null;
  const kept = values.map((v) => cleanText(v)).filter(Boolean);
  return kept.length ? kept.join(', ') : null;
}

/** "21-Nov-2026 09:00 AM to 27-Nov-2026 04:00 PM", or whichever end is known. */
function dateRange(from, to) {
  const a = cleanText(from);
  const b = cleanText(to);
  const real = (v) => v && !/^(na|n\/a|nil|none)$/i.test(v);
  if (real(a) && real(b)) return `${a} to ${b}`;
  if (real(a)) return `from ${a}`;
  if (real(b)) return `until ${b}`;
  return null;
}
