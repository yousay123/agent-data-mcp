// Provider security metadata, not a business/data/visualization protocol.
// Verified against official larksuite/cli v1.0.69, commit 4e44e51beff0:
// shortcuts/base/{base_ops,table_ops,field_ops,record_ops}.go.
// Unknown providers/actions remain denied; do not infer creation from Risk.
export const LARK_RESOURCE_RULES = Object.freeze([
  Object.freeze({
    kind: 'lark-docs-ai-v1', revision: 'cli-1.0.69-docs-ai-policy1', command: 'docs/+create', method: 'POST',
    collection: '/open-apis/docs_ai/v1/documents', objectKind: 'document',
    responseIds: Object.freeze(['document.document_id', 'document_id']),
    within(method, segments) { return segments.length === 0 && ['GET', 'PUT'].includes(method); },
  }),
  Object.freeze({
    kind: 'lark-docx-v1', revision: 'docx-v1-policy1', command: 'docs/+create', method: 'POST',
    collection: '/open-apis/docx/v1/documents', objectKind: 'document',
    responseIds: Object.freeze(['document.document_id', 'document_id']),
    within(method, segments) {
      if (segments.length === 0) return method === 'GET';
      if (segments[0] !== 'blocks') return false;
      if (segments.length === 1) return method === 'GET';
      if (segments.length === 2) return ['GET', 'PATCH'].includes(method);
      return segments.length === 3 && ['children', 'descendant', 'batch_update'].includes(segments[2])
        && ['GET', 'POST', 'PATCH'].includes(method);
    },
  }),
  Object.freeze({
    kind: 'lark-base-v3', revision: 'cli-1.0.69-4e44e51-policy1', command: 'base/+base-create', method: 'POST', collection: '/open-apis/base/v3/bases',
    responseIds: Object.freeze(['base_token', 'app_token']), objectKind: 'base',
    within(method, segments) {
      if (segments[0] !== 'tables') return false;
      if (segments.length === 1) return ['GET', 'POST'].includes(method);
      if (segments.length === 2) return ['GET', 'PATCH', 'DELETE'].includes(method);
      if (!['fields', 'records', 'views'].includes(segments[2])) return false;
      if (segments.length === 3) return ['GET', 'POST'].includes(method);
      if (segments.length !== 4) return false;
      if (segments[2] === 'records' && ['batch_create', 'batch_update', 'batch_delete'].includes(segments[3])) return method === 'POST';
      return ['GET', 'PATCH', 'DELETE'].includes(method);
    },
  }),
]);

export function larkResourceTarget(rules, method, pathname) {
  for (const rule of rules) {
    const prefix = rule.collection + '/';
    if (!pathname.startsWith(prefix)) continue;
    const [id, ...segments] = pathname.slice(prefix.length).split('/');
    if (!/^[A-Za-z0-9_-]{4,200}$/.test(id) || segments.some(part => !/^[A-Za-z0-9_-]{4,200}$/.test(part))) continue;
    if (rule.within(method, segments)) return {rule, id};
  }
}
