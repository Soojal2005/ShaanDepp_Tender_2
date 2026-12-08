/**
 * Market category catalogue for the "Browse by category" picker on Tender Results
 * — the popular GeM product and service lines, grouped the way GeM groups them.
 *
 * This is the FRONTEND mirror: it carries only `key`, `label`, `type` and the
 * group each category belongs to, enough to render the picker. The keyword `seed`
 * terms behind each category live only in the backend
 * (backend/src/content/marketCategories.js) and are resolved there from the
 * `marketCategory` query parameter, so the two files cannot drift on the keywords.
 * The `key` and `label` values MUST stay byte-for-byte identical with the backend.
 */

/** Display groups, in the order the picker shows them. */
export const MARKET_GROUPS = [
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
];

const g = (group) => MARKET_GROUPS.find((x) => x.key === group)?.type ?? 'goods';
const c = (key, label, group) => ({ key, label, group, type: g(group) });

export const MARKET_CATEGORIES = [
  // Popular products
  c('desktop-computers', 'Desktop Computers', 'it-products'),
  c('laptops', 'Laptops & Notebooks', 'it-products'),
  c('computer-printers', 'Computer Printers', 'it-products'),
  c('tablet-computers', 'Tablet Computers', 'it-products'),

  c('buses', 'Buses', 'automobiles'),
  c('tractors', 'Tractors', 'automobiles'),
  c('cars', 'Cars', 'automobiles'),
  c('utility-vehicles', 'Utility Vehicles', 'automobiles'),

  c('classroom-desking', 'Classroom Desking', 'furniture'),
  c('executive-tables', 'Executive Tables', 'furniture'),
  c('revolving-chairs', 'Revolving Chairs', 'furniture'),
  c('file-storage', 'Movable File Storage', 'furniture'),

  c('hand-sanitizer', 'Hand Sanitizer', 'medical-products'),
  c('surgical-gloves', 'Surgical Gloves', 'medical-products'),
  c('syringes', 'Disposable Syringes', 'medical-products'),

  c('stationery', 'Stationery Items', 'office-stationery'),
  c('registers-diaries', 'Diaries & Registers', 'office-stationery'),
  c('gel-pens', 'Gel Pens', 'office-stationery'),
  c('maplitho-paper', 'Maplitho Paper', 'office-stationery'),

  c('led-luminaire', 'LED Luminaire', 'electrical'),
  c('mccb', 'Circuit Breakers (MCCB)', 'electrical'),
  c('telecom-cable', 'Telecommunication Cable', 'electrical'),

  c('television', 'Television (TV)', 'electronics'),
  c('refrigerators', 'Domestic Refrigerators', 'electronics'),

  c('bed-sheets', 'Cotton Bed Sheets', 'textiles'),
  c('cotton-towels', 'Cotton Towels', 'textiles'),

  c('steel-tubes', 'Steel Tubes & Bars', 'pipes-fittings'),
  c('cpvc-pipe', 'CPVC Pipe', 'pipes-fittings'),

  // Trending / emerging services
  c('manpower-outsourcing', 'Manpower Outsourcing', 'manpower-security'),
  c('security-manpower', 'Security Manpower Service', 'manpower-security'),
  c('manpower-empanelment', 'Manpower Empanelment (UPCOS)', 'manpower-security'),

  c('facility-management', 'Facility Management Services', 'facility-catering'),
  c('catering', 'Catering Services', 'facility-catering'),
  c('cooling-water-treatment', 'Cooling Water Treatment', 'facility-catering'),

  c('cab-taxi-hiring', 'Cab & Taxi Hiring', 'transport-hiring'),
  c('bus-hiring', 'Bus Hiring Service', 'transport-hiring'),
  c('goods-transport', 'Goods Transport Service', 'transport-hiring'),

  c('printing-services', 'Printing Services', 'printing-media'),
  c('newspaper-supply', 'Newspaper & Magazine Supply', 'printing-media'),
  c('event-management', 'Event & Exhibition Management', 'printing-media'),

  c('amc-it', 'IT Annual Maintenance (AMC)', 'it-digital'),
  c('email-messaging', 'Enterprise Email Messaging', 'it-digital'),
  c('managed-ict', 'Managed ICT & Network Services', 'it-digital'),
  c('drone-service', 'Drone as a Service', 'it-digital'),

  c('repair-overhauling', 'Repair & Overhauling', 'professional-technical'),
  c('safety-training', 'Safety & Emergency Training', 'professional-technical'),
  c('csr-monitoring', 'CSR Project Monitoring', 'professional-technical'),
  c('medical-equipment-om', 'Medical Equipment O&M', 'professional-technical'),
  c('revenue-based-services', 'Revenue Based Services', 'professional-technical'),
];

const BY_KEY = new Map(MARKET_CATEGORIES.map((x) => [x.key, x]));

/** The category for a key, or null. */
export const marketCategoryByKey = (key) => (key ? BY_KEY.get(key) ?? null : null);

/** Categories bucketed under their group, in group order — for an optgroup list. */
export const marketCategoriesByGroup = () =>
  MARKET_GROUPS.map((group) => ({
    ...group,
    categories: MARKET_CATEGORIES.filter((x) => x.group === group.key),
  })).filter((group) => group.categories.length > 0);
