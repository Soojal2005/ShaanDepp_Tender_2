/**
 * Single source of truth for the firm's public contact details.
 *
 * These are hardcoded on purpose: the site must always show the correct phone,
 * email, WhatsApp and address regardless of what any server environment is
 * configured with. Values are taken from Shan-Deep's official reference sheet.
 * The live domain is procure-brain.in (the .com seen on older material is a dead
 * placeholder).
 */
export const CONTACT = Object.freeze({
  company: 'Shan-Deep Management Advisory',
  phone: '+91 79743 92235',
  whatsappNumber: '919301039191',
  email: 'shantanu.trivedi@procure-brain.in',
  website: 'www.procure-brain.in',
  domain: 'procure-brain.in',
  address: Object.freeze({
    line1: 'Willow B302, Spring Valley Dew',
    line2: 'Katara Hills, Bhopal',
    city: 'Bhopal',
    region: 'Madhya Pradesh',
    pincode: '462043',
    full: 'Willow B302, Spring Valley Dew, Katara Hills, Bhopal, Madhya Pradesh – 462043',
  }),
  registration: Object.freeze({ business: 'BHOP260407SE000586', gst: '23APSPT2592R1ZR' }),
});
