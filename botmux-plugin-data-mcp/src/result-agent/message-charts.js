import { stripChartStyles, safeChartStyleAudit } from './chart-styles.js';
// Presentation recovery only: the host owns chart-format validation/fallback.
export const MESSAGE_TEXT_BYTES = 20_000;
const notice = '图表数据点过多，未展示，可让我导出 Excel。';

function compactJson(source) {
  // Do not parse/stringify numeric tokens: that can round large integers or
  // decimals. Strip only JSON whitespace outside strings, preserving all tokens.
  let quoted = false, escaped = false, result = '';
  for (const char of source) {
    if (quoted) {
      result += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') { quoted = true; result += char; }
    else if (!/[ \t\r\n]/u.test(char)) result += char;
  }
  return result;
}

export function prepareMessageCharts(text, audit) {
  const parts = [], charts = [];
  const lines = text.match(/[^\n]*\n|[^\n]+$/gu) || [];
  let fence;
  for (const line of lines) {
    if (!fence) {
      const start = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?\n?$/u);
      if (!start) { parts.push(line); continue; }
      fence = { delimiter: start[1], chart: /^(?:vega-lite|vegalite)[ \t]*$/u.test(start[2].trim()), lines: [line] };
    } else {
      fence.lines.push(line);
      const close = line.trim();
      if (close.length < fence.delimiter.length || ![...close].every(char => char === fence.delimiter[0])) continue;
      if (!fence.chart) parts.push(fence.lines.join(''));
      else {
        const body = fence.lines.slice(1, -1).join('');
        let compact = fence.lines.join('');
        try {
          JSON.parse(body); // Syntax only; parsed values are never reserialized.
          const normalized = stripChartStyles(body);
          if(audit){const counts={...safeChartStyleAudit(audit).chartStyleRemovals};for(const [key,count] of Object.entries(normalized.removed))counts[key]=Math.min(10000,(counts[key]||0)+count);Object.assign(audit,safeChartStyleAudit({chartStyleRemovals:counts}));}
          compact = '```vega-lite\n' + compactJson(normalized.text) + '\n```' + (line.endsWith('\n') ? '\n' : '');
        } catch { /* Keep malformed JSON exactly as authored for host fallback. */ }
        const index = parts.push(compact) - 1;
        charts.push({ index, bytes: Buffer.byteLength(compact) });
      }
      fence = undefined;
    }
  }
  if (fence) {
    const index = parts.push(fence.lines.join('')) - 1;
    if (fence.chart) charts.push({ index, bytes: Buffer.byteLength(parts[index]) });
  }
  let bytes = Buffer.byteLength(parts.join(''));
  // Keep fitting prose intact and remove only as many charts as necessary.
  // If prose alone exceeds the cap, retain the existing paragraph-budget
  // behavior rather than dropping an otherwise small chart to no benefit.
  const proseBytes = bytes - charts.reduce((sum, chart) => sum + chart.bytes, 0);
  const budget = proseBytes > MESSAGE_TEXT_BYTES ? proseBytes + MESSAGE_TEXT_BYTES - 128 : MESSAGE_TEXT_BYTES;
  for (const chart of charts.sort((a, b) => b.bytes - a.bytes)) {
    if (bytes <= budget) break;
    const replacement = notice + (parts[chart.index].endsWith('\n') ? '\n' : '');
    bytes += Buffer.byteLength(replacement) - chart.bytes;
    parts[chart.index] = replacement;
  }
  return parts.join('');
}
