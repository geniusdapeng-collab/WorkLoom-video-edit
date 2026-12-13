/** Render the quote as returned by the service. A native CNY quote has no USD amount. */
export function formatStudioPrice(usd: number | null, cny: number | null, separator: "≈" | "/" = "≈"): string | null {
  const dollars = usd !== null && Number.isFinite(usd) && usd >= 0 ? `$${usd}` : null;
  const yuan = cny !== null && Number.isFinite(cny) && cny >= 0 ? `¥${cny}` : null;
  return dollars && yuan ? `${dollars} ${separator} ${yuan}` : dollars ?? yuan;
}
