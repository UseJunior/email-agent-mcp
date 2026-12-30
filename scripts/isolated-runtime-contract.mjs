/** Compare identities, not just counts: a duplicate can hide a missing tool. */
export function toolContractError(tools, expectedNames) {
  if (!Array.isArray(tools) || tools.some(tool => typeof tool?.name !== 'string')) {
    return 'Malformed tools/list response';
  }
  const names = tools.map(tool => tool.name).sort();
  const expected = [...expectedNames].sort();
  if (new Set(names).size !== names.length) return 'Duplicate tool names';
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    return `Tool identity mismatch: expected ${expected.join(', ')}, got ${names.join(', ')}`;
  }
  return null;
}

/** The parser release email-core must resolve for itself in an installed copy. */
export const MIN_HTML_PARSER_VERSION = '9.0.25';
/** Generous on purpose: these conversions take milliseconds. */
export const CONVERSION_BUDGET_MS = 5000;

function versionAtLeast(version, minimum) {
  const parts = value => String(value).split('.').map(part => Number.parseInt(part, 10));
  const [a, b] = [parts(version), parts(minimum)];
  for (let k = 0; k < 3; k++) {
    if (!Number.isInteger(a[k])) return false;
    if (a[k] !== b[k]) return a[k] > b[k];
  }
  return true;
}

/**
 * Check what the installed email-core reported about its HTML conversion.
 * The repository pins one parser with a root override, which an installed copy
 * does not get, so this is where the installed dependency layout is exercised.
 */
export function converterContractError(report) {
  if (!report || typeof report !== 'object' || !Array.isArray(report.conversions)) {
    return 'Malformed converter report';
  }
  if (!versionAtLeast(report.parserVersion, MIN_HTML_PARSER_VERSION)) {
    return `email-core resolves node-html-parser ${report.parserVersion}; expected ${MIN_HTML_PARSER_VERSION} or newer`;
  }
  for (const conversion of report.conversions) {
    if (conversion.output !== conversion.expected) {
      return `Conversion "${conversion.name}" returned ${JSON.stringify(String(conversion.output).slice(0, 80))}; expected ${JSON.stringify(conversion.expected)}`;
    }
    if (!(conversion.elapsedMs < CONVERSION_BUDGET_MS)) {
      return `Conversion "${conversion.name}" took ${conversion.elapsedMs} ms; budget is ${CONVERSION_BUDGET_MS} ms`;
    }
  }
  return null;
}
