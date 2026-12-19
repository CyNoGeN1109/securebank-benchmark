/** ISO 3166-1 alpha-2 codes offered in KYC forms (supported jurisdictions only). */
export const COUNTRIES: ReadonlyArray<readonly [string, string]> = [
  ['US', 'United States'], ['CA', 'Canada'], ['GB', 'United Kingdom'], ['IE', 'Ireland'], ['DE', 'Germany'],
  ['FR', 'France'], ['ES', 'Spain'], ['IT', 'Italy'], ['NL', 'Netherlands'], ['BE', 'Belgium'], ['PT', 'Portugal'],
  ['AT', 'Austria'], ['CH', 'Switzerland'], ['SE', 'Sweden'], ['NO', 'Norway'], ['DK', 'Denmark'], ['FI', 'Finland'],
  ['PL', 'Poland'], ['CZ', 'Czechia'], ['AU', 'Australia'], ['NZ', 'New Zealand'], ['JP', 'Japan'], ['SG', 'Singapore'],
  ['IN', 'India'], ['MX', 'Mexico'], ['BR', 'Brazil'],
];

const BY_CODE = new Map(COUNTRIES.map(([c, n]) => [c, n]));

export function countryName(code: string): string | undefined {
  return BY_CODE.get(code);
}
