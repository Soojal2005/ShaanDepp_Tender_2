/**
 * Market category catalogue — the popular Government e-Marketplace (GeM) product
 * and service lines, grouped the way GeM groups them (Popular Product Categories,
 * Trending / Emerging Services). It is the single source of truth for the keyword
 * sets behind the "Browse by category" picker on Tender Results.
 *
 * Every category is a small bundle of search terms (`seed`) plus the `industry`
 * it rolls up to, so that choosing a category:
 *   - scopes the Tender Results (awards) and the live-bid analysis to exactly the
 *     tenders/results about that product or service, and
 *   - improves per-subscriber matching: a registration industry expands to these
 *     seeds too (see industries.js seedKeywordsForIndustry).
 *
 * `seed` is deliberately BROAD so that scoping a results/analysis query returns
 * every matching record (completeness over precision). The alert-matching path,
 * which must not flood a subscriber's digest, uses only the DISTINCTIVE seeds —
 * see distinctiveSeeds() — so a floody single word like "paper" or "car" never
 * becomes an alert keyword while a phrase like "desktop computer" does.
 *
 * The frontend mirror (src/content/marketCategories.js) carries only key / label
 * / type / group so the picker can render; the seeds live here and are resolved
 * server-side from the `marketCategory` query parameter, so the two can never
 * drift on the thing that matters (the keywords). The `key` and `label` values
 * MUST stay byte-for-byte identical between the two files.
 */

/** @typedef {{ key: string, label: string, type: 'goods'|'service', group: string, industry: string, seed: string[] }} MarketCategory */

/** Display groups, in the order the picker shows them. */
export const MARKET_GROUPS = Object.freeze([
  { key: 'it-products', label: 'IT Products', type: 'goods' },
  { key: 'automobiles', label: 'Automobiles', type: 'goods' },
  { key: 'furniture', label: 'Furniture', type: 'goods' },
  { key: 'medical-products', label: 'Medical Products', type: 'goods' },
  { key: 'office-stationery', label: 'Office Supplies & Stationery', type: 'goods' },
  { key: 'electrical', label: 'Electrical Appliances', type: 'goods' },
  { key: 'electronics', label: 'Electronic Equipment', type: 'goods' },
  { key: 'textiles', label: 'Textile Products', type: 'goods' },
  { key: 'pipes-fittings', label: 'Pipes & Fittings', type: 'goods' },
  { key: 'manpower-security', label: 'Manpower & Security Services', type: 'service' },
  { key: 'facility-catering', label: 'Facility & Catering Services', type: 'service' },
  { key: 'transport-hiring', label: 'Transport & Hiring Services', type: 'service' },
  { key: 'printing-media', label: 'Printing & Media Services', type: 'service' },
  { key: 'it-digital', label: 'IT & Digital Services', type: 'service' },
  { key: 'professional-technical', label: 'Professional & Technical Services', type: 'service' },
]);

/** @type {ReadonlyArray<MarketCategory>} */
export const MARKET_CATEGORIES = Object.freeze([
  // ---- Popular products ----------------------------------------------------
  // IT Products
  c('desktop-computers', 'Desktop Computers', 'it-products', 'Information Technology & Hardware', ['desktop computer', 'desktop', 'computer']),
  c('laptops', 'Laptops & Notebooks', 'it-products', 'Information Technology & Hardware', ['laptop', 'notebook']),
  c('computer-printers', 'Computer Printers', 'it-products', 'Information Technology & Hardware', ['computer printer', 'printer']),
  c('tablet-computers', 'Tablet Computers', 'it-products', 'Information Technology & Hardware', ['tablet computer', 'tablet']),

  // Automobiles
  c('buses', 'Buses', 'automobiles', 'Vehicles & Transport Services', ['bus', 'buses']),
  c('tractors', 'Tractors', 'automobiles', 'Agriculture & Allied', ['tractor']),
  c('cars', 'Cars', 'automobiles', 'Vehicles & Transport Services', ['motor car', 'car']),
  c('utility-vehicles', 'Utility Vehicles', 'automobiles', 'Vehicles & Transport Services', ['utility vehicle']),

  // Furniture
  c('classroom-desking', 'Classroom Desking', 'furniture', 'Furniture & Interiors', ['classroom desk', 'desking', 'desk']),
  c('executive-tables', 'Executive Tables', 'furniture', 'Furniture & Interiors', ['executive table', 'office table']),
  c('revolving-chairs', 'Revolving Chairs', 'furniture', 'Furniture & Interiors', ['revolving chair', 'chair']),
  c('file-storage', 'Movable File Storage', 'furniture', 'Furniture & Interiors', ['file storage', 'storage system', 'compactor']),

  // Medical products
  c('hand-sanitizer', 'Hand Sanitizer', 'medical-products', 'Medical & Healthcare Equipment', ['hand sanitizer', 'sanitizer']),
  c('surgical-gloves', 'Surgical Gloves', 'medical-products', 'Medical & Healthcare Equipment', ['surgical glove', 'examination glove']),
  c('syringes', 'Disposable Syringes', 'medical-products', 'Medical & Healthcare Equipment', ['disposable syringe', 'syringe']),

  // Office supplies & stationery
  c('stationery', 'Stationery Items', 'office-stationery', 'Office Supplies & Stationery', ['stationery item', 'stationery']),
  c('registers-diaries', 'Diaries & Registers', 'office-stationery', 'Office Supplies & Stationery', ['diary', 'register']),
  c('gel-pens', 'Gel Pens', 'office-stationery', 'Office Supplies & Stationery', ['gel pen', 'pen']),
  c('maplitho-paper', 'Maplitho Paper', 'office-stationery', 'Office Supplies & Stationery', ['maplitho paper', 'paper']),

  // Electrical appliances
  c('led-luminaire', 'LED Luminaire', 'electrical', 'Electrical Equipment & Supplies', ['led luminaire', 'led light', 'luminaire']),
  c('mccb', 'Circuit Breakers (MCCB)', 'electrical', 'Electrical Equipment & Supplies', ['molded case circuit breaker', 'mccb', 'circuit breaker']),
  c('telecom-cable', 'Telecommunication Cable', 'electrical', 'Electrical Equipment & Supplies', ['telecommunication cable', 'cable']),

  // Electronic equipment
  c('television', 'Television (TV)', 'electronics', 'Electrical Equipment & Supplies', ['television', 'tv']),
  c('refrigerators', 'Domestic Refrigerators', 'electronics', 'Electrical Equipment & Supplies', ['refrigerator', 'domestic refrigerator']),

  // Textile products
  c('bed-sheets', 'Cotton Bed Sheets', 'textiles', 'Uniforms & Textiles', ['bed sheet', 'cotton bed sheet']),
  c('cotton-towels', 'Cotton Towels', 'textiles', 'Uniforms & Textiles', ['cotton towel', 'towel']),

  // Pipes & fittings
  c('steel-tubes', 'Steel Tubes & Bars', 'pipes-fittings', 'Water Supply & Sanitation', ['steel tube', 'tubular', 'steel bar']),
  c('cpvc-pipe', 'CPVC Pipe', 'pipes-fittings', 'Water Supply & Sanitation', ['cpvc pipe', 'cpvc', 'pipe fitting']),

  // ---- Trending / emerging services ---------------------------------------
  // Manpower & security
  c('manpower-outsourcing', 'Manpower Outsourcing', 'manpower-security', 'Manpower & Security Services', ['manpower outsourcing', 'manpower', 'outsourcing']),
  c('security-manpower', 'Security Manpower Service', 'manpower-security', 'Manpower & Security Services', ['security manpower', 'security guard', 'security service']),
  c('manpower-empanelment', 'Manpower Empanelment (UPCOS)', 'manpower-security', 'Manpower & Security Services', ['empanelment of manpower', 'manpower empanelment', 'upcos']),

  // Facility & catering
  c('facility-management', 'Facility Management Services', 'facility-catering', 'Housekeeping & Facility Management', ['facility management', 'housekeeping', 'sanitation']),
  c('catering', 'Catering Services', 'facility-catering', 'Food & Catering', ['catering service', 'catering', 'mess']),
  c('cooling-water-treatment', 'Cooling Water Treatment', 'facility-catering', 'HVAC & Air Conditioning', ['cooling water treatment', 'chemical treatment of cooling water', 'water treatment']),

  // Transport & hiring
  c('cab-taxi-hiring', 'Cab & Taxi Hiring', 'transport-hiring', 'Vehicles & Transport Services', ['cab hiring', 'taxi hiring', 'vehicle hiring']),
  c('bus-hiring', 'Bus Hiring Service', 'transport-hiring', 'Vehicles & Transport Services', ['bus hiring', 'bus hire']),
  c('goods-transport', 'Goods Transport Service', 'transport-hiring', 'Vehicles & Transport Services', ['goods transport', 'transport service']),

  // Printing & media
  c('printing-services', 'Printing Services', 'printing-media', 'Printing & Publishing', ['printing service', 'paper based printing', 'printing']),
  c('newspaper-supply', 'Newspaper & Magazine Supply', 'printing-media', 'Printing & Publishing', ['newspaper supply', 'magazine supply', 'newspaper']),
  c('event-management', 'Event & Exhibition Management', 'printing-media', 'Consultancy & Professional Services', ['event management', 'exhibition', 'seminar']),

  // IT & digital services
  c('amc-it', 'IT Annual Maintenance (AMC)', 'it-digital', 'Information Technology & Hardware', ['annual maintenance service', 'amc', 'computer maintenance']),
  c('email-messaging', 'Enterprise Email Messaging', 'it-digital', 'Information Technology & Hardware', ['enterprise email', 'email messaging', 'messaging service']),
  c('managed-ict', 'Managed ICT & Network Services', 'it-digital', 'Information Technology & Hardware', ['managed service provider', 'ict', 'network management']),
  c('drone-service', 'Drone as a Service', 'it-digital', 'Consultancy & Professional Services', ['drone as a service', 'drone', 'drone service']),

  // Professional & technical services
  c('repair-overhauling', 'Repair & Overhauling', 'professional-technical', 'Consultancy & Professional Services', ['repair and overhauling', 'overhauling', 'repair service']),
  c('safety-training', 'Safety & Emergency Training', 'professional-technical', 'Fire & Safety Equipment', ['safety training', 'emergency response', 'fire safety']),
  c('csr-monitoring', 'CSR Project Monitoring', 'professional-technical', 'Consultancy & Professional Services', ['csr project', 'project monitoring', 'impact assessment']),
  c('medical-equipment-om', 'Medical Equipment O&M', 'professional-technical', 'Medical & Healthcare Equipment', ['medical equipment maintenance', 'operation and maintenance of medical equipment', 'medical equipment']),
  c('revenue-based-services', 'Revenue Based Services', 'professional-technical', 'Consultancy & Professional Services', ['revenue based service', 'revenue share']),
]);

/** Build one frozen category row. */
function c(key, label, group, industry, seed) {
  const type = MARKET_GROUPS.find((g) => g.key === group)?.type ?? 'goods';
  return Object.freeze({ key, label, type, group, industry, seed: Object.freeze([...seed]) });
}

const BY_KEY = new Map(MARKET_CATEGORIES.map((x) => [x.key, x]));

/** The category for a key, or null. */
export function categoryByKey(key) {
  if (!key) return null;
  return BY_KEY.get(String(key).trim()) ?? null;
}

/** The broad seed keywords for a category key (for complete results/analysis scoping), or []. */
export function seedForCategory(key) {
  return categoryByKey(key)?.seed ? [...categoryByKey(key).seed] : [];
}

/**
 * The floody single words that must never become an alert keyword on their own —
 * they match a huge slice of the catalogue and would drown a subscriber's digest.
 * A phrase that CONTAINS one of these (e.g. "desktop computer", "gel pen") is fine.
 */
const FLOODY = new Set([
  'computer', 'paper', 'pen', 'cable', 'chair', 'desk', 'car', 'bus', 'tv', 'pipe',
  'bar', 'table', 'towel', 'register', 'diary', 'tablet', 'glove', 'syringe',
]);

/**
 * The distinctive seeds of a seed list — the ones safe to use as alert-matching
 * keywords. A multi-word phrase is always distinctive; a single word is kept only
 * when it is not in the floody set.
 */
export function distinctiveSeeds(seed) {
  return (seed ?? []).filter((s) => s.includes(' ') || !FLOODY.has(s.toLowerCase()));
}

/**
 * The extra distinctive matching keywords an industry gains from the categories
 * that roll up to it. Deduped case-insensitively. Used by industries.js so a
 * subscriber who registered with that industry matches these product/service
 * lines without any extra set-up.
 */
export function distinctiveSeedsForIndustry(industry) {
  if (!industry) return [];
  const want = String(industry).trim().toLowerCase();
  const seen = new Set();
  const out = [];
  for (const cat of MARKET_CATEGORIES) {
    if (cat.industry.toLowerCase() !== want) continue;
    for (const s of distinctiveSeeds(cat.seed)) {
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
    }
  }
  return out;
}
