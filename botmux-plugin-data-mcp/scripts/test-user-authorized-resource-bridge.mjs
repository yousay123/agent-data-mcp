import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ResultStore} from '../src/mcp/result-store.js';
import {ResourceOperationScope} from '../src/mcp/resource-operation-scope.js';
import {openBotmuxUserLease} from '../src/private-tools/user-credential.js';
import {requestBotmuxUserGrant} from '../src/mcp/private-botmux-user-grant.js';

if (process.env.BOTMUX_FENCED_RUN !== '1') throw new Error('fenced_runtime_required');
const home = mkdtempSync(join(tmpdir(), 'user-resource-bridge-'));
let sequence = 0;
const makeFrame = (method, path, value = {}) => ({callId: (++sequence).toString(16).padStart(48, '0'),
  command: 'api', method, url: 'https://open.feishu.cn' + path,
  body: Buffer.from(JSON.stringify(value)).toString('base64')});
const makeAck = (frame, value) => ({callId: frame.callId, status: 200,
  body: Buffer.from(JSON.stringify(value)).toString('base64')});
function setup(gate) {
  const identity = {unionId: 'on_component', appId: 'cli_component', sessionId: `component-${++sequence}`};
  const caller = {...identity, openId: 'ou_component', turnId: 'om_component'};
  const store = new ResultStore({pluginHome: join(home, caller.sessionId), secret: 'component-secret-'.repeat(3)});
  const metadata = store.put(identity, {state: 'opaque'});
  const revision = {version: metadata.version, generationId: metadata.generationId};
  let active = true;
  const approve = async () => true;
  approve.objects = gate;
  const options = {store, identity, revision, caller, approve, channelId: 'a'.repeat(64), resourceIdentity: 'bot',
    assertLive: async () => {if (!active) throw new Error('revoked');},
    assertAuthority() {if (!active) throw new Error('revoked');}};
  return {scope: new ResourceOperationScope(options), options, revoke() {active = false;}};
}
try {
  for (const path of ['/open-apis/docs_ai/v1/documents/doc_component', '/open-apis/base/v3/bases/base_component/tables']) {
    let botWrites = 0;
    const denied = setup(async request => {
      assert.equal(request.action, 'objects.begin');
      assert.equal(request.body, '');
      return false;
    });
    await assert.rejects(async () => {await denied.scope.begin(makeFrame(path.includes('docs_ai') ? 'PUT' : 'POST', path)); botWrites++;}, /user_write_permission_required/);
    assert.equal(botWrites, 0);
  }
  for (const [path, method, id, kind] of [
    ['/open-apis/docs_ai/v1/documents/doc_component', 'PUT', 'doc_component', 'document'],
    ['/open-apis/base/v3/bases/base_component/tables', 'POST', 'base_component', 'base'],
    ['/open-apis/docx/v1/documents/doc_component/blocks/block_component/children', 'POST', 'doc_component', 'document'],
  ]) {
    const calls = [];
    const context = setup(async request => {calls.push(request); return true;});
    const frame = makeFrame(method, path + '?filter=PRIVATE_QUERY_SENTINEL', {content: 'PRIVATE_SENTINEL'});
    await context.scope.begin(frame);
    await context.scope.acknowledge(makeAck(frame, {code: 0, data: {private: 'PROVIDER_SENTINEL'}}));
    assert.deepEqual(calls.map(request => request.action), ['objects.begin', 'objects.ack']);
    assert.deepEqual(calls[0].object, {kind, id});
    assert.deepEqual(calls[1].providerAck, {code: 0, objectId: id});
    assert.equal(calls[0].intentHash, calls[1].intentHash);
    assert.ok(!JSON.stringify(calls).includes('SENTINEL'));
    assert.equal(context.scope.read().pending, null);
  }
  for (const [path, value] of [
    ['/open-apis/docs_ai/v1/documents', {content: 'PRIVATE_SENTINEL'}],
    ['/open-apis/docs_ai/v1/documents', {content: '<title>PRIVATE</title>'}],
    ['/open-apis/docx/v1/documents', {title: 'PRIVATE'}],
    ['/open-apis/base/v3/bases', {name: 'PRIVATE'}],
  ]) {
    const requests = [];
    const context = setup(async request => {requests.push(request); return true;});
    const create = makeFrame('POST', path, value);
    await context.scope.begin(create);
    const isBase = path.includes('/base/');
    await context.scope.acknowledge(makeAck(create, {code: 0, data: isBase ? {app_token: 'base_created'} : {document: {document_id: 'doc_created'}}}));
    assert.equal(context.scope.read().resourceId, isBase ? 'base_created' : 'doc_created');
    assert.equal(context.scope.read().pending, null);
    assert.deepEqual(requests.map(request => request.action), ['objects.begin', 'objects.ack']);
    assert.ok(!JSON.stringify(requests).includes('PRIVATE'));
  }
  let registrationAvailable = false;
  const calls = [];
  const created = setup(async request => {calls.push(request); return request.action === 'objects.begin' || registrationAvailable;});
  const frame = makeFrame('POST', '/open-apis/docx/v1/documents', {title: 'PRIVATE_CREATED_TITLE'});
  await created.scope.begin(frame);
  assert.equal(calls[0].object, undefined);
  const ack = makeAck(frame, {code: 0, data: {document: {document_id: 'doc_new_component'}}});
  await assert.rejects(created.scope.acknowledge(ack), /resource_registration_required/);
  assert.ok(created.scope.read().pending);
  await assert.rejects(created.scope.begin(makeFrame('PATCH', '/open-apis/docx/v1/documents/doc_new_component/blocks/block_component', {})), /outcome_unknown/);
  registrationAvailable = true;
  assert.equal(await created.scope.recoverStoredAcknowledgement(), true);
  assert.equal(created.scope.read().resourceId, 'doc_new_component');
  assert.equal(created.scope.read().pending, null);
  assert.equal(calls.at(-1).object.id, 'doc_new_component');
  const updateCreated = makeFrame('PUT', '/open-apis/docs_ai/v1/documents/doc_new_component', {content: 'PRIVATE_SENTINEL'});
  await created.scope.begin(updateCreated);
  await created.scope.acknowledge(makeAck(updateCreated, {code: 0}));
  for (const [collection, id, kind, providerType] of [
    ['/open-apis/docx/v1/documents', 'doc_transfer', 'document', 'docx'],
    ['/open-apis/docs_ai/v1/documents', 'doc_transfer_ai', 'document', 'docx'],
    ['/open-apis/base/v3/bases', 'base_transfer', 'base', 'bitable'],
  ]) {
    const approvals = [], objectCalls = [];
    const transferContext = setup(async request => {objectCalls.push(request); return true;});
    const approve = async request => {approvals.push(request); return true;};
    approve.objects = transferContext.options.approve.objects;
    const scope = new ResourceOperationScope({...transferContext.options, approve});
    const create = makeFrame('POST', collection, kind === 'base' ? {name: 'PRIVATE'} : {content: 'PRIVATE'});
    await scope.begin(create);
    await scope.acknowledge(makeAck(create, {code: 0, data: kind === 'base' ? {app_token: id} : {document: {document_id: id}}}));
    const transferPath = `/open-apis/drive/v1/permissions/${id}/members/transfer_owner`;
    const transfer = makeFrame('POST', `${transferPath}?type=${providerType}&old_owner_perm=edit`,
      {member_type: 'openid', member_id: transferContext.options.caller.openId});
    for (const invalid of [
      makeFrame('POST', `${transferPath}?type=${providerType}&old_owner_perm=edit`, {member_type: 'openid', member_id: 'ou_foreign'}),
      makeFrame('POST', `${transferPath}?type=${providerType === 'docx' ? 'bitable' : 'docx'}&old_owner_perm=edit`, {member_type: 'openid', member_id: transferContext.options.caller.openId}),
      makeFrame('POST', `${transferPath}?type=${providerType}&old_owner_perm=full_access`, {member_type: 'openid', member_id: transferContext.options.caller.openId}),
      makeFrame('POST', `${transferPath}?type=${providerType}&old_owner_perm=edit&remove_old_owner=true`, {member_type: 'openid', member_id: transferContext.options.caller.openId}),
      makeFrame('POST', `/open-apis/drive/v1/permissions/foreign_root/members/transfer_owner?type=${providerType}&old_owner_perm=edit`, {member_type: 'openid', member_id: transferContext.options.caller.openId}),
      makeFrame('POST', `/open-apis/drive/v1/permissions/${id}/members`, {member_type: 'openid', member_id: 'ou_foreign', perm: 'edit'}),
    ]) await assert.rejects(scope.begin(invalid), /resource_outside_operation/);
    await scope.begin(transfer);
    assert.equal(approvals.length, 2);
    assert.equal(JSON.parse(approvals.at(-1).body).action, 'owner_transfer');
    const actual = objectCalls.at(-1);
    assert.equal(actual.url, 'https://open.feishu.cn' + transferPath);
    assert.deepEqual(actual.object, {kind, id});
    assert.equal(actual.body, '');
    assert.ok(!JSON.stringify(actual).includes('member_id'));
    assert.equal(scope.read().resourceId, id);
    await scope.acknowledge(makeAck(transfer, {code: 0}));
    assert.equal(scope.read().state, 'transferred');
  }
  const unrequested = setup(async request => !request.url.endsWith('/transfer_owner'));
  const owned = makeFrame('POST', '/open-apis/docx/v1/documents', {title: 'PRIVATE'});
  await unrequested.scope.begin(owned);
  await unrequested.scope.acknowledge(makeAck(owned, {code: 0, data: {document: {document_id: 'doc_no_consent'}}}));
  await assert.rejects(unrequested.scope.begin(makeFrame('POST', '/open-apis/drive/v1/permissions/doc_no_consent/members/transfer_owner?type=docx&old_owner_perm=edit',
    {member_type: 'openid', member_id: unrequested.options.caller.openId})), /user_write_permission_required/);
  assert.equal(unrequested.scope.read().resourceId, 'doc_no_consent');
  let context;
  context = setup(async request => {if (request.action === 'objects.ack') context.revoke(); return true;});
  const interrupted = makeFrame('PUT', '/open-apis/docs_ai/v1/documents/doc_component');
  await context.scope.begin(interrupted);
  await assert.rejects(context.scope.acknowledge(makeAck(interrupted, {code: 0})), /revoked/);
  assert.ok(context.scope.read().pending);

  const cfg = {larkAppId: 'cli_component', larkAppSecret: 'synthetic', protectedResults: true, sandbox: true};
  const caller = {appId: cfg.larkAppId, openId: 'ou_component', unionId: 'on_component', sessionId: 'component', turnId: 'om_component'};
  const forwarded = [];
  const deps = {load: () => [cfg], register() {}, native: () => false, tenant: async () => 'synthetic',
    confirm: async request => {forwarded.push(request); return true;}};
  const lease = await openBotmuxUserLease({allowedAppIds: [cfg.larkAppId], resourceIdentity: 'bot'}, caller, Date.now() + 60_000, deps);
  const request = calls.at(-1);
  await lease.operationAuthority(request);
  assert.equal(forwarded.at(-1).caller.openId, caller.openId);
  await assert.rejects(lease.operationAuthority({...request, caller: {...caller, openId: 'ou_foreign'}}), /invalid_request/);
  await assert.rejects(lease.operationAuthority({...request, providerAck: {...request.providerAck, canUserRead: true}}), /invalid_request/);
  await assert.rejects(lease.operationAuthority({...request, body: 'PRIVATE_SENTINEL'}), /invalid_request/);
  let now = Date.now();
  const timed = await openBotmuxUserLease({allowedAppIds: [cfg.larkAppId], resourceIdentity: 'bot'}, caller, now + 60_000,
    {...deps, confirm: async value => {if (value.action === 'objects.ack') now += 60_001; return true;}}, () => now);
  await assert.rejects(timed.operationAuthority(request), /authority_revoked|deadline/);

  const privateHome = realpathSync(home) + '/private';
  mkdirSync(privateHome, {mode: 0o700});
  const registryPath = join(privateHome, 'state.json');
  const tracePath = join(privateHome, 'trace.json');
  writeFileSync(registryPath, JSON.stringify(cfg), {mode: 0o600});
  const source = `import {readFileSync,writeFileSync} from 'node:fs';
export const load=()=>[JSON.parse(readFileSync(process.env.BOTS_CONFIG,'utf8'))];
export const register=()=>{}; export const native=()=>false;
export const token=async()=>null; export const authState=()=>({state:'authorized'});
export const resolve=async()=>({ok:false}); export const tenant=async()=> 'synthetic';
export const confirm=async request=>{writeFileSync(${JSON.stringify(tracePath)},JSON.stringify(request));return true;};`;
  const librarySha256 = createHash('sha256').update(source).digest('hex');
  const libraryFile = `botmux-user-library-${librarySha256}.mjs`;
  writeFileSync(join(privateHome, libraryFile), source, {mode: 0o400});
  const ipcLease = await requestBotmuxUserGrant({authSource: 'botmux-user', privateHome, registryPath,
    libraryFile, librarySha256, allowedAppIds: [cfg.larkAppId], resourceIdentity: 'bot'}, caller, Date.now() + 10_000);
  try {
    assert.equal(await ipcLease.confirmOperation.objects(request), true);
    const actual = JSON.parse(readFileSync(tracePath, 'utf8'));
    assert.deepEqual(actual.caller, caller);
    assert.deepEqual(actual.providerAck, request.providerAck);
    assert.equal(actual.action, 'objects.ack');
    assert.equal(actual.deadlineMs, ipcLease.expiresAt);
    await assert.rejects(ipcLease.confirmOperation.objects({...request, object: {...request.object, text: 'PRIVATE_SENTINEL'}}), /confirmation_unavailable/);
  } finally {ipcLease.release();}
  console.log('user resource bridge: user/bot distinction, shared Docs/Base writes, bot-owned content create/ACK, explicit pinned owner transfer, pending recovery/revocation, helper whitelist passed; synthetic only');
} finally {rmSync(home, {recursive: true, force: true});}
