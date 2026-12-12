/** All three viewers must reject partial measurements, even across text runs. */
export const partialUnitQuotes: [string, string][] = [
  ['5 (m/s)²', '5 (m/s)'], ['5 (m/s)^2', '5 (m/s)'], ['5 [m/s] ** 2', '5 [m/s]'],
  ['5 (m/s)² ± 1', '5 (m/s)²'], ['5 W/[m·K]⁻²', '5 W/[m·K]'],
  ['5 W/[m²·K] ± 1 W/[m²·K]', '5 W/[m²·K]'],
  ['5 W/[m²·K] ± 1 W/[m²·K]', '1 W/[m²·K]'],
  ['5 W / [ m² · K ] ± 1', '5 W / [ m² · K ]'],
  ['5 W/(m²·K) to 8 W/(m²·K)', '5 W/(m²·K)'],
  ['5 W/[m²·K]–8 W/[m²·K]', '8 W/[m²·K]'],
  ['Coefficient 5 W/(m²·K)', 'Coefficient 5 W'], ['5 W/(m²·K)', '5 W/(m²'],
  ['5 W / ( m² · K )', '5 W /'], ['5 W/[m²·K]', '5 W'], ['5 (N·m)/s', '5 (N·m)'],
  ['5 m²/s', '5 m²'], ['5 m^2 / s', '5 m^2'], ['5 m ^ 2 / s', '5 m ^ 2'],
  ['5 m² / s', '5 m² /'], ['5 m⁻²·K', '5 m⁻²'], ['5 m^{2}/s', '5 m^{2}'],
  ['5 cm**2 / s', '5 cm**2'], ['5 kg/m²/s', '5 kg/m²'],
  ['Acceleration 5 m / s²', 'Acceleration 5 m / s'], ['Acceleration 5 m/s²', 'Acceleration 5 m/s'],
  ['5 kg · m / s²', '5 kg · m / s'], ['5 m ／ s ⁻ ²', '5 m ／ s'],
]
