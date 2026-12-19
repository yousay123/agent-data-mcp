import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { RESULT_TOOL_TIMEOUT_MS } from '../result-agent/execution-budget.js';
import { ACCESS_AUDIT_ID_HEADER, validAccessAuditId } from './access-audit-response.js';

// The same body/error/deadline lifecycle serves Unix sockets and HTTP(S).
// Never put raw network exceptions, response bodies or credentials in errors.
export function requestServiceJson({ url, socketPath, path, headers, payload, timeoutMs = RESULT_TOOL_TIMEOUT_MS, maxResponseBytes }) {
  return new Promise((resolve, reject) => {
    let req, response, timer, settled=false;
    function finish(error, value) {
      if(settled)return;settled=true;clearTimeout(timer);
      if(error){
        const auditId = error === 'limit' ? validAccessAuditId(response?.headers[ACCESS_AUDIT_ID_HEADER]) : undefined;
        req?.destroy();response?.destroy();
        const failure = new Error(error === 'limit' ? 'data_mcp_service_response_too_large'
          : error === 'timeout' ? 'data_mcp_service_transport_timeout' : 'data_mcp_service_transport_failed');
        if (auditId) failure.auditId = auditId;
        reject(failure);
      }else resolve(value);
    }
    try {
      if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1)throw new Error();
      if(maxResponseBytes !== undefined && (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1))throw new Error();
      const body=JSON.stringify(payload);
      const options={method:'POST',headers:{...headers,'content-length':Buffer.byteLength(body)}};
      const receive=res=>{
        response=res;const chunks=[];const ok=res.statusCode>=200&&res.statusCode<300;
        let receivedBytes = 0;
        res.on('error',()=>finish('response'));
        res.on('aborted',()=>finish('response'));
        res.on('close',()=>{if(!res.complete)finish('response');});
        res.on('data',chunk=>{
          if (settled || !ok) return;
          receivedBytes += chunk.length;
          if (maxResponseBytes !== undefined && receivedBytes > maxResponseBytes) {
            finish('limit'); return;
          }
          chunks.push(chunk);
        });
        res.on('end',()=>finish(null,{ok,status:res.statusCode,
          text:async()=>ok?Buffer.concat(chunks).toString('utf8'):''}));
        if (ok && maxResponseBytes !== undefined && Number(res.headers['content-length']) > maxResponseBytes) finish('limit');
      };
      if(socketPath)req=httpRequest({...options,socketPath,path},receive);
      else {
        const endpoint=new URL(url);
        const transport=endpoint.protocol==='https:'?httpsRequest:httpRequest;
        req=transport(endpoint,options,receive);
      }
      req.on('error',()=>finish('request'));
      timer=setTimeout(()=>finish('timeout'),timeoutMs);timer.unref?.();
      req.end(body);
    }catch{finish('request');}
  });
}
