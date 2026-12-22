/**
 * Best-effort US city/state parser for a free-form address line.
 */

const US_STATES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA',
  'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
  'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT',
  'VA', 'WA', 'WV', 'WI', 'WY', 'DC',
]);

// Full names for the abbreviations above, for matching prose such as "Boise, Idaho".
export const US_STATE_NAMES = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado',
  CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho',
  IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana',
  ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota',
  MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada',
  NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina',
  ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
  RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas',
  UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia',
  WI: 'Wisconsin', WY: 'Wyoming', DC: 'District of Columbia',
};

/**
 * Parse an address value into { city, state } best-effort. Handles the common
 * "123 Main St, Portland, OR 97201" and "Portland, OR" shapes; returns nulls
 * when it can't find a 2-letter state token.
 */
export function parseCityState(address) {
  if (typeof address !== 'string' || !address.trim()) return { city: null, state: null };
  const parts = address.split(',').map((p) => p.trim()).filter(Boolean);
  let state = null;
  let city = null;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const tokens = parts[i].split(/\s+/);
    const stTok = tokens.find((t) => US_STATES.has(t.toUpperCase()));
    if (stTok) {
      state = stTok.toUpperCase();
      // City is the comma-part immediately before the state part (or the part's
      // leading tokens if state shares the part).
      if (i > 0) city = parts[i - 1];
      else if (tokens.length > 1) city = tokens.slice(0, tokens.indexOf(stTok)).join(' ') || null;
      break;
    }
  }
  return { city: city || null, state };
}
