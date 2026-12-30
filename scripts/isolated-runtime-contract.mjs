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
/** What each conversion the installed copy is asked to run must return. */
export const EXPECTED_CONVERSIONS = Object.freeze({
  ordinary: '## Agenda\n\nSee **notes**',
  'deeply nested, closed': 'deep text',
  'deeply nested, never closed': 'deep text',
});

const RELEASE_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** `[major, minor, patch]` of a plain release version; null for anything else, pre-releases included. */
function releaseVersion(value) {
  const match = typeof value === 'string' ? RELEASE_VERSION_RE.exec(value) : null;
  return match ? match.slice(1).map(Number) : null;
}

function versionAtLeast(version, minimum) {
  for (let k = 0; k < 3; k++) {
    if (version[k] !== minimum[k]) return version[k] > minimum[k];
  }
  return true;
}

/**
 * Check what the installed email-core reported about its HTML conversion.
 * The repository pins one parser with a root override, which an installed copy
 * does not get, so this is where the installed dependency layout is exercised.
 * Anything missing, malformed or unexpected is a failure.
 */
export function converterContractError(report) {
  if (!report || typeof report !== 'object' || !Array.isArray(report.conversions)) {
    return 'Malformed converter report';
  }
  const parser = releaseVersion(report.parserVersion);
  if (!parser || !versionAtLeast(parser, releaseVersion(MIN_HTML_PARSER_VERSION))) {
    return `email-core resolves node-html-parser ${report.parserVersion}; expected release ${MIN_HTML_PARSER_VERSION} or newer`;
  }
  if (!releaseVersion(report.markdownParserVersion)) {
    return `node-html-markdown resolves node-html-parser ${report.markdownParserVersion}; expected a release version`;
  }
  const expectedNames = Object.keys(EXPECTED_CONVERSIONS);
  if (report.conversions.some(conversion => typeof conversion?.name !== 'string')) {
    return 'Malformed converter report';
  }
  const names = report.conversions.map(conversion => conversion.name).sort();
  if (JSON.stringify(names) !== JSON.stringify([...expectedNames].sort())) {
    return `Conversion mismatch: expected ${expectedNames.join(', ')}, got ${names.join(', ')}`;
  }
  for (const { name, output, elapsedMs } of report.conversions) {
    const expected = EXPECTED_CONVERSIONS[name];
    if (typeof output !== 'string' || output !== expected) {
      return `Conversion "${name}" returned ${JSON.stringify(String(output).slice(0, 80))}; expected ${JSON.stringify(expected)}`;
    }
    if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
      return `Conversion "${name}" reported no usable duration`;
    }
    if (elapsedMs >= CONVERSION_BUDGET_MS) {
      return `Conversion "${name}" took ${elapsedMs} ms; budget is ${CONVERSION_BUDGET_MS} ms`;
    }
  }
  return null;
}
