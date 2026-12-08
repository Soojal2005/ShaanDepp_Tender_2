/**
 * Registry of Indian government e-procurement portals.
 *
 * Almost every central and state portal runs NIC's "GePNIC" software, so one
 * browser adapter (browser.js) + parser (parseListPage) + normalizer
 * (normalizeCpppTender) cover them all — only the host and the app context path
 * differ (CPPP/etenders use /eprocure/app, the rest use /nicgep/app).
 *
 * Hosts/paths were taken from a maintained open-source registry and each host's
 * robots.txt was checked (2026-10-30): all enabled hosts allow crawling. The
 * crawler reads only the captcha-free "Tenders by Closing Date" listing.
 *
 * Disabled entries are portals that must not be crawled (robots.txt) or that run
 * non-GePNIC software needing their own adapter — noted per entry.
 */

const listQuery = '?page=FrontEndListTendersbyDate&service=page';
// Legacy-Tapestry AOC (results) deep link, used as a fallback after the
// "Results of Tenders" menu link. The query is shared across portals; the app
// context path (/eprocure/app vs /nicgep/app) is the per-portal part, so it must
// come from the portal's own appPath — not a hard-coded /eprocure/app default.
const aocQuery = '?page=WebTenderStatusLists&service=page';

/** @type {{id,name,state,type,baseUrl,appPath,enabled,note?}[]} */
export const GEPNIC_PORTALS = [
  // --- Central portals & PSUs ----------------------------------------------
  { id: 'cppp', name: 'CPPP (Central Public Procurement Portal)', state: null, type: 'central_portal', baseUrl: 'https://eprocure.gov.in', appPath: '/eprocure/app', enabled: true },
  { id: 'etenders', name: 'Central eTenders (MoRTH/NHAI etc.)', state: null, type: 'central_portal', baseUrl: 'https://etenders.gov.in', appPath: '/eprocure/app', enabled: true },
  { id: 'defence', name: 'Defence (defproc)', state: null, type: 'central_portal', baseUrl: 'https://defproc.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'pmgsy', name: 'PMGSY (Rural Roads)', state: null, type: 'central_portal', baseUrl: 'https://pmgsytenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'coalindia', name: 'Coal India', state: null, type: 'psu_direct', baseUrl: 'https://coalindiatenders.nic.in', appPath: '/nicgep/app', enabled: true },
  { id: 'ntpc', name: 'NTPC', state: null, type: 'psu_direct', baseUrl: 'https://eprocurentpc.nic.in', appPath: '/nicgep/app', enabled: true },
  // The rest of GePNIC's public-sector-enterprise deployments. Each was probed
  // on 2026-11-01 and serves the same captcha-free listing as the others.
  { id: 'iocl', name: 'IndianOil (IOCL)', state: null, type: 'psu_direct', baseUrl: 'https://iocletenders.nic.in', appPath: '/nicgep/app', enabled: true },
  { id: 'bhel', name: 'BHEL', state: null, type: 'psu_direct', baseUrl: 'https://eprocurebhel.co.in', appPath: '/nicgep/app', enabled: true },
  { id: 'bel', name: 'Bharat Electronics (BEL)', state: null, type: 'psu_direct', baseUrl: 'https://eprocurebel.co.in', appPath: '/nicgep/app', enabled: true },
  { id: 'mazagondock', name: 'Mazagon Dock Shipbuilders', state: null, type: 'psu_direct', baseUrl: 'https://eprocuremdl.nic.in', appPath: '/nicgep/app', enabled: true },
  { id: 'grse', name: 'Garden Reach Shipbuilders (GRSE)', state: null, type: 'psu_direct', baseUrl: 'https://eprocuregrse.co.in', appPath: '/nicgep/app', enabled: true },
  { id: 'hsl', name: 'Hindustan Shipyard', state: null, type: 'psu_direct', baseUrl: 'https://eprocurehsl.nic.in', appPath: '/nicgep/app', enabled: true },
  { id: 'goashipyard', name: 'Goa Shipyard', state: null, type: 'psu_direct', baseUrl: 'https://eprocuregsl.nic.in', appPath: '/nicgep/app', enabled: true },
  { id: 'cpcl', name: 'Chennai Petroleum (CPCL)', state: null, type: 'psu_direct', baseUrl: 'https://cpcletenders.nic.in', appPath: '/nicgep/app', enabled: true },
  { id: 'midhani', name: 'Midhani', state: null, type: 'psu_direct', baseUrl: 'https://eprocuremidhani.nic.in', appPath: '/nicgep/app', enabled: true },
  { id: 'beml', name: 'BEML', state: null, type: 'psu_direct', baseUrl: 'https://eprocurebeml.nic.in', appPath: '/nicgep/app', enabled: true },

  // --- State / UT portals (GePNIC) -----------------------------------------
  { id: 'mp', name: 'Madhya Pradesh', state: 'Madhya Pradesh', type: 'state_portal', baseUrl: 'https://mptenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'up', name: 'Uttar Pradesh', state: 'Uttar Pradesh', type: 'state_portal', baseUrl: 'https://etender.up.nic.in', appPath: '/nicgep/app', enabled: true },
  { id: 'rajasthan', name: 'Rajasthan', state: 'Rajasthan', type: 'state_portal', baseUrl: 'https://eproc.rajasthan.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'tamilnadu', name: 'Tamil Nadu', state: 'Tamil Nadu', type: 'state_portal', baseUrl: 'https://tntenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'odisha', name: 'Odisha', state: 'Odisha', type: 'state_portal', baseUrl: 'https://tendersodisha.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'kerala', name: 'Kerala', state: 'Kerala', type: 'state_portal', baseUrl: 'https://etenders.kerala.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'westbengal', name: 'West Bengal', state: 'West Bengal', type: 'state_portal', baseUrl: 'https://wbtenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'jharkhand', name: 'Jharkhand', state: 'Jharkhand', type: 'state_portal', baseUrl: 'https://jharkhandtenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'haryana', name: 'Haryana', state: 'Haryana', type: 'state_portal', baseUrl: 'https://etenders.hry.nic.in', appPath: '/nicgep/app', enabled: true },
  { id: 'punjab', name: 'Punjab', state: 'Punjab', type: 'state_portal', baseUrl: 'https://eproc.punjab.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'himachal', name: 'Himachal Pradesh', state: 'Himachal Pradesh', type: 'state_portal', baseUrl: 'https://hptenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'uttarakhand', name: 'Uttarakhand', state: 'Uttarakhand', type: 'state_portal', baseUrl: 'https://uktenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'goa', name: 'Goa', state: 'Goa', type: 'state_portal', baseUrl: 'https://eprocure.goa.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'assam', name: 'Assam', state: 'Assam', type: 'state_portal', baseUrl: 'https://assamtenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'jammukashmir', name: 'Jammu & Kashmir', state: 'Jammu and Kashmir', type: 'state_portal', baseUrl: 'https://jktenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'delhi', name: 'Delhi', state: 'Delhi', type: 'state_portal', baseUrl: 'https://govtprocurement.delhi.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'chandigarh', name: 'Chandigarh', state: 'Chandigarh', type: 'state_portal', baseUrl: 'https://etenders.chd.nic.in', appPath: '/nicgep/app', enabled: true },
  { id: 'tripura', name: 'Tripura', state: 'Tripura', type: 'state_portal', baseUrl: 'https://tripuratenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'manipur', name: 'Manipur', state: 'Manipur', type: 'state_portal', baseUrl: 'https://manipurtenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'meghalaya', name: 'Meghalaya', state: 'Meghalaya', type: 'state_portal', baseUrl: 'https://meghalayatenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'mizoram', name: 'Mizoram', state: 'Mizoram', type: 'state_portal', baseUrl: 'https://mizoramtenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'nagaland', name: 'Nagaland', state: 'Nagaland', type: 'state_portal', baseUrl: 'https://nagalandtenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'sikkim', name: 'Sikkim', state: 'Sikkim', type: 'state_portal', baseUrl: 'https://sikkimtender.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'arunachal', name: 'Arunachal Pradesh', state: 'Arunachal Pradesh', type: 'state_portal', baseUrl: 'https://arunachaltenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'puducherry', name: 'Puducherry', state: 'Puducherry', type: 'state_portal', baseUrl: 'https://pudutenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'andaman', name: 'Andaman & Nicobar', state: 'Andaman and Nicobar Islands', type: 'state_portal', baseUrl: 'https://eprocure.andamannicobar.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'dnhdd', name: 'Daman & Diu (DD)', state: 'Dadra and Nagar Haveli and Daman and Diu', type: 'state_portal', baseUrl: 'https://ddtenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'dnh', name: 'Dadra & Nagar Haveli (DNH)', state: 'Dadra and Nagar Haveli and Daman and Diu', type: 'state_portal', baseUrl: 'https://dnhtenders.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'ladakh', name: 'Ladakh', state: 'Ladakh', type: 'state_portal', baseUrl: 'https://tenders.ladakh.gov.in', appPath: '/nicgep/app', enabled: true },
  { id: 'lakshadweep', name: 'Lakshadweep', state: 'Lakshadweep', type: 'state_portal', baseUrl: 'https://tendersutl.gov.in', appPath: '/nicgep/app', enabled: true },

  // --- Must not crawl / not plain GePNIC: need their own handling -----------
  { id: 'maharashtra', name: 'Maharashtra (mahatenders)', state: 'Maharashtra', type: 'state_portal', baseUrl: 'https://mahatenders.gov.in', appPath: '/nicgep/app', enabled: false, note: 'robots.txt: Disallow / (verified 2026-10-30)' },
  { id: 'karnataka', name: 'Karnataka (KPPP)', state: 'Karnataka', type: 'state_portal', baseUrl: 'https://kppp.karnataka.gov.in', appPath: '/', enabled: false, note: 'tender listing behind a Keycloak login' },
  { id: 'gujarat', name: 'Gujarat (nProcure)', state: 'Gujarat', type: 'state_portal', baseUrl: 'https://tender.nprocure.com', appPath: '/', adapter: 'nprocure', enabled: true },
  { id: 'bihar', name: 'Bihar', state: 'Bihar', type: 'state_portal', baseUrl: 'https://eproc2.bihar.gov.in', appPath: '/', adapter: 'bihar', enabled: true },
  { id: 'andhra', name: 'Andhra Pradesh', state: 'Andhra Pradesh', type: 'state_portal', baseUrl: 'https://tender.apeprocurement.gov.in', appPath: '/', adapter: 'vupadhi', enabled: true },
  { id: 'telangana', name: 'Telangana', state: 'Telangana', type: 'state_portal', baseUrl: 'https://tender.telangana.gov.in', appPath: '/', adapter: 'vupadhi', enabled: true },
  { id: 'chhattisgarh', name: 'Chhattisgarh', state: 'Chhattisgarh', type: 'state_portal', baseUrl: 'https://eproc.cgstate.gov.in', appPath: '/', enabled: false, note: 'text captcha required — cannot automate without circumvention' },
  { id: 'ireps', name: 'IREPS (Indian Railways)', state: null, type: 'psu_direct', baseUrl: 'https://www.ireps.gov.in', appPath: '/', enabled: false, note: 'robots.txt: Disallow / (verified 2026-11-01)' },

  // --- Accessible, NOT plain GePNIC, own adapter built ---------------------
  // ISRO/DoS eProc: public server-rendered listing (one table, ~96 tenders, no
  // login on the list), parsed by a dedicated cheerio adapter (sources/isro).
  { id: 'isro', name: 'ISRO / Dept. of Space eProc', state: null, type: 'central_portal', baseUrl: 'https://eproc.isro.gov.in', appPath: '/', adapter: 'isro', enabled: true },
  // POWERGRID: the SAP bidding portal (etender.powergrid.in) is login-walled, but
  // the PUBLIC "Published Tenders" index (apps.powergrid.in/pgciltenders) is a
  // plain server-rendered ASP.NET page — parsed by the cheerio adapter (sources/powergrid).
  { id: 'powergrid', name: 'POWERGRID (published tenders)', state: null, type: 'psu_direct', baseUrl: 'https://apps.powergrid.in', appPath: '/pgciltenders/u/', adapter: 'powergrid', enabled: true },
  // HPCL: the eProc login page also carries a public, server-rendered "Public
  // Tenders" table — read by the cheerio adapter (sources/hpcl). No login needed.
  { id: 'hpcl', name: 'Hindustan Petroleum (HPCL)', state: null, type: 'psu_direct', baseUrl: 'https://etender.hpcl.co.in', appPath: '/', adapter: 'hpcl', enabled: true },

  // BPCL: the bidding SPA (bpcleproc.in) hides its list behind an encrypted search,
  // but abcProcure's public dashboard (bpcltenders.eproc.in/Product/publicDash) is
  // server-rendered and login-free — read by the cheerio adapter (sources/bpcl).
  // It shows the current live tenders (a subset; full archive = future enhancement).
  { id: 'bpcl', name: 'Bharat Petroleum (BPCL)', state: null, type: 'psu_direct', baseUrl: 'https://bpcltenders.eproc.in', appPath: '/Product/publicDash', adapter: 'bpcl', enabled: true },

  // CPWD: NIC-TMS; the login-looking entry hides a PUBLIC "All Tenders" DataTable
  // (newest-first). The browser-driven adapter (sources/cpwd) opens it and walks
  // the first pages. CPWD publishes estimated value + EMD, so those are captured.
  { id: 'cpwd', name: 'CPWD (Central Public Works)', state: null, type: 'central_portal', baseUrl: 'https://etender.cpwd.gov.in', appPath: '/', adapter: 'cpwd', enabled: true },

  // GeM (Government e-Marketplace): the public "All Bids" page loads its bids with
  // a CSRF-guarded JSON POST that every visitor's browser makes, and robots.txt
  // allows it (re-checked 2026-11-26; the earlier "active WAF" note does not apply
  // to this listing). ~44k live bids, so it is crawled by its OWN job (`crawl-gem`,
  // sources/gem) as a resumable closing-day sweep — never by crawl-gepnic. Bid PDFs
  // are public, so every GeM bid carries a downloadable document. Its source_url
  // IS that PDF (`sourceUrlIsDocument`), so the "Open on source portal" link uses
  // the All Bids page instead (see tenderPortalUrl).
  { id: 'gem', name: 'GeM (Government e-Marketplace)', state: null, type: 'gem', baseUrl: 'https://bidplus.gem.gov.in', appPath: '/all-bids', adapter: 'gem', sourceUrlIsDocument: true, enabled: true },
];

/** Adapters crawled by a dedicated job of their own, so crawl-gepnic skips them. */
export const OWN_JOB_ADAPTERS = new Set(['gem']);

/** Build the per-portal options the browser client / runner need. */
export function portalClientOptions(portal) {
  return {
    baseUrl: portal.baseUrl,
    startPath: portal.appPath,
    listPath: `${portal.appPath}${listQuery}`,
    // AOC (results) deep link built from THIS portal's app path, so the results
    // crawl hits /nicgep/app on state portals instead of the wrong /eprocure/app.
    aocPath: `${portal.appPath}${aocQuery}`,
    aocLinkText: 'Results of Tenders',
    tableSelector: '#table',
    state: portal.state ?? null,
  };
}

export const enabledPortals = () => GEPNIC_PORTALS.filter((p) => p.enabled);

/** The enabled portals the shared crawl-gepnic job walks (not those with their own job). */
export const sweepPortals = () => enabledPortals().filter((p) => !OWN_JOB_ADAPTERS.has(p.adapter));

/** The portal registry entry for a provider id, or null. */
export const portalById = (id) => GEPNIC_PORTALS.find((p) => p.id === id) ?? null;

/**
 * True for a plain GePNIC portal (no custom adapter). These are the ones whose
 * documents are session-bound and served on demand through the browser worker;
 * adapter portals (nProcure/Bihar/Vupadhi) have their own flows and durable or
 * no documents, so they are not handled by the GePNIC download worker.
 */
export const isGepnicProvider = (id) => {
  const p = portalById(id);
  return Boolean(p && !p.adapter);
};

// An internal key (POWERGRID's tender GUID) rather than a number bidders use.
const OPAQUE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The portal's own Tender / Bid ID for a crawled tender, to show beside its
 * reference number. Every crawler stores it as `source_id` — GePNIC's
 * "2026_PWD_123456_1" (the ID bidders search the portal by), Bihar/nProcure/
 * Vupadhi/CPWD's numeric tender IDs — while `tender_no` holds the department's
 * reference / NIT number. Returns null when there is nothing extra to show: not a
 * crawled portal (vendor feed, Excel), the ID equals the reference number already
 * shown (ISRO, HPCL, BPCL, GeM), or it is an internal GUID (POWERGRID).
 */
export function portalTenderId(providerId, sourceId, tenderNo) {
  if (!portalById(providerId)) return null;
  const id = String(sourceId ?? '').trim();
  if (!id || OPAQUE_ID.test(id)) return null;
  if (id.toLowerCase() === String(tenderNo ?? '').trim().toLowerCase()) return null;
  return id;
}

/**
 * A public portal URL to show the user for a tender, derived from its provider
 * id. Used as the "original portal link" in the tender detail so EVERY crawled
 * tender links back to its source — independent of `source_url`, which the
 * detail back-fill uses as its "already detailed" marker and is only set for
 * the subset of tenders whose detail page was fetched.
 *
 * GePNIC portals have no stable per-tender public URL (their detail links are
 * session-scoped and captcha-gated), so this points at the portal's
 * captcha-free "Tenders by Closing Date" listing, where the tender is findable
 * by its id. Custom-adapter portals point at their public landing page.
 *
 * Returns null for a provider that is not a crawled portal (e.g. the vendor API
 * or an Excel import); those carry their own `source_url` instead.
 */
export const portalPublicUrl = (id) => {
  const p = portalById(id);
  if (!p) return null;
  try {
    return new URL(p.adapter ? p.appPath : `${p.appPath}${listQuery}`, p.baseUrl).toString();
  } catch {
    return null;
  }
};

/**
 * The "Open on source portal" link for a tender: its stored per-tender URL when
 * that is a web page (ISRO/POWERGRID deep links, detail-fetched GePNIC links),
 * else the portal's public page. For a portal whose source_url is the tender's
 * document file (GeM's bid PDF), the stored URL would download a PDF instead of
 * opening the portal, so the portal page wins there; the PDF stays reachable
 * from the tender's Documents tab.
 */
export const sourceUrlIsDocument = (providerId) => Boolean(portalById(providerId)?.sourceUrlIsDocument);

export function tenderPortalUrl(providerId, sourceUrl) {
  const portal = portalPublicUrl(providerId);
  if (portal && sourceUrlIsDocument(providerId)) return portal;
  return sourceUrl ?? portal;
}
