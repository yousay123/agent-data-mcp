// Presentation-only deletions. Keep numeric/string tokens and field mappings
// byte-for-byte; never deserialize and stringify the data values.
const MARK_STYLES = new Set(['color','fill','stroke','opacity','fillOpacity','strokeOpacity','strokeWidth','strokeDash','size','cornerRadius','cornerRadiusEnd','cursor']);
const FIELDS = ['width','height','data.name','encoding.scale','encoding.axis','encoding.legend','encoding.sort','encoding.xOffset','encoding.tooltip','result.spec',...Array.from(MARK_STYLES,key=>'mark.'+key)];
export function safeChartStyleAudit(value){
 const counts=value?.chartStyleRemovals;
 const safe=Object.fromEntries(FIELDS.flatMap(key=>Number.isSafeInteger(counts?.[key])&&counts[key]>0?[[key,Math.min(counts[key],10000)]]:[]));
 return Object.keys(safe).length?{chartStyleRemovals:safe}:{};
}
function style(path,key){
 if(path.length===0&&['width','height'].includes(key))return key;
 if(path.length===1&&path[0]==='data'&&key==='name')return 'data.name';
 if(path.length===1&&path[0]==='encoding'&&['xOffset','tooltip'].includes(key))return 'encoding.'+key;
 if(path.length===2&&path[0]==='encoding'&&['scale','axis','legend','sort'].includes(key))return 'encoding.'+key;
 if(path.length===1&&path[0]==='mark'&&MARK_STYLES.has(key))return 'mark.'+key;
}
export function stripChartStyles(source){
 try{
  const parsed=JSON.parse(source); // Inspect shape only, never reserialize data.
  const wrapper=value=>value&&typeof value==='object'&&!Array.isArray(value)&&value.spec&&typeof value.spec==='object'&&!Array.isArray(value.spec)
   && Object.keys(value).every(key=>['spec','path','skipped','warnings'].includes(key));
  let layers=0,payload=parsed;while(wrapper(payload)){layers++;payload=payload.spec;}
  let i=0;const removed={};
  const space=()=>{while(/[ \t\r\n]/.test(source[i]||'!'))i++;};
  const string=()=>{const start=i++;while(i<source.length){if(source[i++]==='"')break;if(source[i-1]==='\\')i++;}return source.slice(start,i);};
  const value=(path,remaining=0)=>{
   space();const start=i,c=source[i];
   if(c==='"')return string();
   if(c==='{'||c==='['){
    i++;space();const close=c==='{'?'}':']',parts=[];let index=0,inner;
    const unwrap=remaining>0;
    while(source[i]!==close){
     let key,rawKey;if(c==='{'){rawKey=string();key=JSON.parse(rawKey);space();i++;}else key=index++;
     const nested=value(unwrap&&key==='spec'?[]:[...path,key],unwrap&&key==='spec'?remaining-1:0);
     if(unwrap&&key==='spec')inner=nested;
     const field=c==='{'&&style(path,key);
     if(field)removed[field]=(removed[field]||0)+1;
     else parts.push(c==='{'?rawKey+':'+nested:nested);
     space();if(source[i]===','){i++;space();}else break;
    }
    i++;if(unwrap){removed['result.spec']=(removed['result.spec']||0)+1;return inner;}
    return c+parts.join(',')+close;
   }
   while(i<source.length&&!/[,}\]\s]/.test(source[i]))i++;
   return source.slice(start,i);
  };
  const text=value([],layers);return {text,removed};
 }catch{return {text:source,removed:{}};} // Malformed/opaque content stays the host's responsibility.
}
