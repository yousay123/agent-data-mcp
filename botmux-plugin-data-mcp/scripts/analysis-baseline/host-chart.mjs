import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';

// Bundle the operator-selected host's implementation into one immutable memory
// snapshot. Both converter and fingerprint refer to those exact bytes, including
// dependencies; a rebuilt host cannot reuse an older ESM path-cache entry.
export async function loadHostChart(root){
 if(typeof root!=='string'||!root)throw Error('evaluation_host_chart_required');
 const home=resolve(root),built=join(home,'dist/im/lark/vega-lite-chart.js'),source=join(home,'src/im/lark/vega-lite-chart.ts');
 const entry=existsSync(built)?built:existsSync(source)?source:undefined;
 if(!entry)throw Error('evaluation_host_chart_missing');
 const {build}=await import('esbuild');
 const result=await build({entryPoints:[entry],bundle:true,write:false,platform:'node',format:'esm',target:'node20',minifyWhitespace:true,legalComments:'none',logLevel:'silent'});
 const code=result.outputFiles[0].text,fingerprint=createHash('sha256').update(code).digest('hex');
 const module=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
 if(typeof module.convertVegaLiteFence!=='function')throw Error('evaluation_host_chart_invalid');
 return {convert:module.convertVegaLiteFence,fingerprint};
}
