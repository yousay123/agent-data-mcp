// Empty is a query outcome, never inferred from a scalar zero or a failure.
export function isSuccessfulEmptyResult(result) {
  const rows = Array.isArray(result?.rows) ? result.rows : result?.data;
  return result?.status === 'success' && result.row_count === 0
    && Array.isArray(rows) && rows.length === 0
    && (!Array.isArray(result.data) || result.data.length === 0);
}

export function emptyResultMarkdown(reason) {
  // This text was supplied before execution. Never interpolate query output.
  const explanation = typeof reason === 'string' && reason.trim()
    ? reason.trim().replace(/\s+/gu, ' ').slice(0, 500) : '查询条件未匹配到记录';
  const plain = explanation.replace(/[\\`*_{}\[\]()<>|]/gu, '\\$&');
  return `本轮已查询，结果为空；原因：${plain}`;
}
