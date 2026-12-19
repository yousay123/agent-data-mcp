// Presentation recovery only; this never grants a URL or a tool permission.
export function deactivateUntrustedUrls(text, resourceUrls = []) {
  const allowed = new Set(resourceUrls.map(value => new URL(value).href));
  const replace = value => {
    const normalized = value.normalize('NFKC');
    try { if (allowed.has(new URL(normalized).href)) return value; } catch {}
    return normalized.replace(/^http/iu, 'hxxp').replace(/\./g, '[.]');
  };
  // A Vega schema is renderer metadata, not a link. Keep the existing schema
  // exception without allowing arbitrary URLs in a chart or in nearby prose.
  const urls = /[hｈ][tｔ][tｔ][pｐ][sｓ]?[：:][／/][／/][^\s<>\x22\x60\\\])}]+/giu;
  return text.replace(/```(?:vega-lite|vegalite)[ \t]*\r?\n[\s\S]*?\n```|[hｈ][tｔ][tｔ][pｐ][sｓ]?[：:][／/][／/][^\s<>\x22\x60\\\])}]+/giu, block => {
    if (!block.startsWith('```')) return replace(block);
    return block.replace(urls, value =>
      /^https:\/\/vega\.github\.io\/schema\/vega-lite\/v[0-9]+(?:\.[0-9]+)*\.json$/u.test(value) ? value : replace(value));
  });
}
export function cleanTruncatedTail(prefix) {
  if (/[\uD800-\uDBFF]$/u.test(prefix)) prefix = prefix.slice(0, -1);
  // A registered URL must not become a new clickable prefix after slicing.
  prefix = prefix.replace(/https?:\/\/[^\s<>\x22\x60\\\])}]*$/giu, '');
  // Do not turn a verified number/percentage into a different numeric token.
  prefix = prefix.replace(/[+-]?[0-9][0-9,.]*(?:[%元万亿KM]|万元|亿元)?$/u, '');
  return prefix;
}
export function truncateReply(text, max = 50000) {
  if (text.length <= max) return text;
  const notice = '\n\n正文过长，已截断。';
  return cleanTruncatedTail(text.slice(0, max - notice.length)) + notice;
}
