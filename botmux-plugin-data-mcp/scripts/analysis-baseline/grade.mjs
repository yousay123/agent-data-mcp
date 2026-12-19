import { inspectMultiCharts } from './multi-chart-grade.mjs';
// Scoring only: the model never receives these aliases or answer checks.
const numberPattern=/[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*(?:%|亿|万)?/g;
const plain=text=>String(text??'').normalize('NFKC').replace(/−|﹣/g,'-').replace(/\*\*/g,'');
const withoutCode=text=>plain(text).replace(/```[^\n]*\n[\s\S]*?\n```/g,'');
function tokens(text){
 const valueText=plain(text).replace(/(?<!\d)\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?!\d)|(?<![\d.,])\d{1,2}:\d{2}(?!\d)/g,'');
 return [...valueText.matchAll(numberPattern)].map(m=>{
  const raw=m[0].replace(/,/g,'').replace(/\s/g,'');
  const decreased=/%$/.test(raw)&&!raw.startsWith('-')&&/(?:下降|减少|降低|下滑)(?:了)?$/.test(valueText.slice(0,m.index).trim());
  return {value:parseFloat(raw)*(decreased?-1:1)*(raw.endsWith('亿')?1e8:raw.endsWith('万')?1e4:1),percent:/%$/.test(raw),prefix:valueText.slice(0,m.index),suffix:valueText.slice(m.index+m[0].length)};
 });
}
const normalized=text=>plain(text).replace(/\s/g,'');
const dateAliases=label=>/^\d{4}-\d\d-\d\d$/.test(label)?[label,label.replace(/-/g,'/'),label.slice(0,4)+'年'+Number(label.slice(5,7))+'月'+Number(label.slice(8))+'日',label.slice(5),label.slice(5).replace('-','/'),Number(label.slice(5,7))+'月'+Number(label.slice(8))+'日']: [label];
const labelsOf=k=>k.labels.flatMap(dateAliases).map(normalized);
const escape=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const labelPattern=label=>(/^\d/.test(label)?'(?<![\\d/年-])':'')+escape(label);
const mentions=(text,labels)=>labels.some(label=>new RegExp(labelPattern(label)).test(normalized(text)));
const isTableLine=line=>String(line??'').includes('|');
const equalNumber=(text,k)=>tokens(text).some(t=>t.percent===(k.unit==='percent')&&Math.abs(t.value-k.value)<=(k.tolerance??0.005));
const matchesValue=(value,k)=>Math.abs(value-k.value)<=(k.tolerance??0.005);
const firstNumberMatches=(text,k)=>{
 const t=tokens(text).find(t=>t.percent===(k.unit==='percent'));
 return !!t&&matchesValue(t.value,k);
};
const amount=String.raw`[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
const differenceEquation=new RegExp(
 String.raw`^=\(?[\p{L}]{0,12}(${amount})(?:元)?-[\p{L}]{0,12}(${amount})(?:元)?\)?=(${amount})(?:元)?(?=$|[。！？；;、]|,(?!\d))`,'u');
function directionalDifference(line,k){
 const direction=/(?:^|[。！？；，,])(?:环比|同比|(?:较|比)(?:上月|上期|上年同期|去年同期))?(增长|增加|上升|下降|减少|下滑)(?:了)?$/;
 return tokens(line).some(t=>{
  const match=direction.exec(t.prefix);
  if(!match||t.percent||t.value<0||!/^(?:元)?(?:$|[。！？；，,])/.test(t.suffix))return false;
  return matchesValue(/下降|减少|下滑/.test(match[1])?-t.value:t.value,k);
 });
}
const cells=line=>line.trim().replace(/^\|/,'').replace(/\|$/,'').split(/(?<!\\)\|/).map(x=>x.trim());
function tableObservations(lines){
 const observations=[];let headers=null;
 for(const line of lines){
  if(!isTableLine(line)){headers=null;continue;}
  const row=cells(line);
  if(row.every(c=>/^:?-{3,}:?$/.test(c)))continue;
  if(!headers){headers=row;continue;}
  const numericCount=row.slice(1).filter(c=>tokens(c).length).length;
  for(let i=1;i<row.length;i++)observations.push({row:row.filter((c,j)=>j===0||!tokens(c).length).join(' '),header:headers[i]||'',value:row[i],multiple:numericCount>1});
 }
 // A compact row without a header is still an unambiguous label/value pair.
 for(let i=0;i<lines.length;i++)if(isTableLine(lines[i])&&!isTableLine(lines[i-1])&&!isTableLine(lines[i+1])){
  const row=cells(lines[i]);if(row.length===2)observations.push({row:row[0],header:'',value:row[1],multiple:false});
 }
 return observations;
}
export function checkKeyNumbers(test,markdown){
 const lines=withoutCode(markdown).split(/\r?\n/).filter(x=>!x.includes('无法与查询结果核对'));
 const observations=tableObservations(lines);
 const allLabels=[...new Set(test.expected.flatMap(labelsOf))].sort((a,b)=>b.length-a.length);
 const anchors=allLabels.length?new RegExp(allLabels.map(labelPattern).join('|'),'g'):null;
 return test.expected.map(k=>{
  const own=labelsOf(k),metrics=(k.metrics||[]).map(normalized);
  const tableMatch=observations.some(o=>{
   const associated=mentions('|'+o.row+'|',own)||mentions(o.header,own)||mentions(o.row+o.header,own)||mentions(o.header+o.row,own);
   if(!associated)return false;
   // Multiple metrics require their own column (or a row metric in a transposed table).
   if(o.multiple&&metrics.length&&!mentions(o.row+o.header,metrics))return false;
   return equalNumber(o.value,k);
  });
  const proseMatch=lines.filter(line=>!isTableLine(line)).some(raw=>{
   const line=normalized(raw),matches=anchors?[...line.matchAll(anchors)]:[];
   return matches.some((match,index)=>{
    if(!own.includes(match[0]))return false;
    const labelEnd=match.index+match[0].length;
    if(k.id==='差额'){
     // Period labels inside an equation also act as anchors. Read the complete
     // equation here so neither operand can stand in for the terminal result.
     const afterLabel=line.slice(labelEnd);
     const equation=differenceEquation.exec(afterLabel);
     if(equation){
      const [current,previous,result]=equation.slice(1).map(value=>Number(value.replace(/,/g,'')));
      return matchesValue(result,k)&&Math.abs(current-previous-result)<=(k.tolerance??0.005);
     }
     if(/^=[^=。！？；;]{1,128}-[^=。！？；;]{1,128}=/.test(afterLabel))return false;
    }
    const span=line.slice(labelEnd,matches[index+1]?.index??line.length).split(/[。！？；]/)[0];
    // A noun may follow its quantity. Bind the immediately preceding record count,
    // never an unrelated number earlier in the sentence.
    if(k.labels.some(label=>/^记录(?:数|总数)?$/.test(label))){
     const preceding=line.slice(0,match.index).match(/([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(?:条|行)\s*$/);
     if(preceding)return firstNumberMatches(preceding[1],k);
    }
    if(!metrics.length)return firstNumberMatches(span,k);
    const numbers=tokens(span).filter(t=>t.percent===(k.unit==='percent'));
    const first=numbers[0];
    const explicit=first&&/数量|笔数|计数|金额|平均|占比|百分比/.test(first.prefix);
    const location=first&&((first.value>=0&&first.value<24&&/^(?:点|时)/.test(first.suffix))||(/^(?:年|月|日)/.test(first.suffix)&&/(?:出现在|发生在|位于|在|于)$/.test(first.prefix)));
    if(!location&&(!explicit||mentions(first.prefix,metrics)))return firstNumberMatches(span,k);
    const positions=metrics.flatMap(metric=>{const at=span.indexOf(metric);return at<0?[]:[{at,metric}];}).sort((a,b)=>a.at-b.at||b.metric.length-a.metric.length);
    if(!positions.length){
     // A location can precede the value in prose: "峰值在某点，为…".
     return location&&numbers.length===2&&/(?:点|时|年|月|日)(?:[，,、：:]?)(?:为|是|达(?:到)?|共|有)?$/.test(numbers[1].prefix)
      &&matchesValue(numbers[1].value,k);
    }
    const {at,metric}=positions[0];
    return firstNumberMatches(span.slice(at+metric.length).split(/[，、;；]/)[0],k);
   });
  });
  const directionalMatch=k.id==='差额'&&!lines.some(line=>mentions(line,own))
   &&lines.some(line=>!isTableLine(line)&&directionalDifference(normalized(line),k));
  return {id:k.id,matched:tableMatch||proseMatch||directionalMatch};
 });
}
export function inspectCharts(markdown,expectedCount=0){
 const blocks=[...String(markdown||'').matchAll(/```(?:vega-lite|vegalite)[ \t]*\r?\n([\s\S]*?)\r?\n```/g)];
 const reasons=[];let points=0;
 for(const [,body] of blocks){
  let chart;try{chart=JSON.parse(body);}catch{reasons.push('invalid_json');continue;}
  if(!chart||typeof chart!=='object'||Array.isArray(chart)){reasons.push('invalid_spec');continue;}
  const mark=typeof chart.mark==='string'?chart.mark:chart.mark?.type;
  if(!['line','bar','point','area','arc'].includes(mark)||['layer','concat','hconcat','vconcat','facet','repeat'].some(k=>k in chart))reasons.push('not_single_mark');
  if(!Array.isArray(chart.data?.values))reasons.push('missing_inline_values');
  else{points+=chart.data.values.length;if(chart.data.values.length>500)reasons.push('point_limit');}
  if(!chart.encoding||typeof chart.encoding!=='object'||Array.isArray(chart.encoding))reasons.push('encoding_missing');
  else for(const [name,channel] of Object.entries(chart.encoding)){
   if(!['x','y','color','theta'].includes(name))reasons.push('encoding_channel');
   if(!channel||typeof channel!=='object'||Array.isArray(channel)||typeof channel.field!=='string'||!channel.field||Object.keys(channel).some(k=>!['field','type','title'].includes(k)))reasons.push('encoding_style');
  }
 }
 return {count:blocks.length,points,supported:reasons.length===0,countMatches:blocks.length===expectedCount,reasons:[...new Set(reasons)]};
}
export function columnMeaning(value){
 let label=normalized(value).toLowerCase().replace(/[_\s-]/g,'');
 label=label.replace(/\((?:条|行|个|笔|家|元|分)\)$/,'');
 label=label.replace(/^(?:合计|总计|累计|汇总)/,'').replace(/(?:合计|总计|累计|汇总)$/,'');
 if(/^(?:组|组别|组名|分组|分组名|分组名称|组别名称|group|groupname)$/.test(label))return 'group';
 if(/^(?:数量|笔数|条数|记录数|计数|count|recordcount)$/.test(label))return 'count';
 if(/^(?:金额|amount|amountcents)$/.test(label))return 'amount';
 if(/^(?:记录编号|记录id|recordid)$/.test(label))return 'record_id';
 return label;
}
export function checkExcel(test,workbooks){
 if(!test.excelRows)return null;
 const cell=value=>normalized(value??'');
 const same=(actual,expected)=>typeof expected==='number'?tokens(actual).length===1&&equalNumber(actual,{value:expected}):cell(actual)===cell(expected);
 const headerMap=row=>test.excelColumns?.map(aliases=>{
  const positions=row.flatMap((c,i)=>aliases.some(alias=>columnMeaning(c)===columnMeaning(alias))?[i]:[]);
  return positions.length===1?positions[0]:-1;
 });
 for(const workbook of workbooks)for(const rows of workbook){
  const usable=map=>map?.every(i=>i>=0)&&new Set(map).size===map.length;
  let columns=rows.map(headerMap).find(usable),found=[],valid=true,totals=[];
  if(!columns)continue;
  for(const row of rows){
   if(!row.some(v=>v!==null&&v!==undefined&&String(v).trim()))continue;
   const map=headerMap(row);
   if(usable(map)){
    if(test.excelOrdered&&map.some((v,i)=>v!==i)){valid=false;break;}
    columns=map;continue;
   }
   const values=columns.map(i=>row[i]??'');
   const label=cell(values.find(v=>cell(v))??'');
   if(/^(?:说明|备注|注[:：]|口径)/.test(label))continue;
   if(/^(?:总计|合计|总额|总数|total|grandtotal)$|(?:数量|金额)(?:总计|合计)$/i.test(label)){totals.push(values);continue;}
   if(/^(?:总计|合计|总额|总数|total|grandtotal)(?:[:：]|(?=[+-]?\d))/i.test(label)){
    // A prose total row is still a numeric assertion; never treat it as a note.
    const numericColumns=test.excelRows[0].flatMap((v,i)=>typeof v==='number'?[i]:[]);
    if(numericColumns.length!==1||!same(label,test.excelRows.reduce((n,r)=>n+r[numericColumns[0]],0)))valid=false;
    continue;
   }
   // A title/note is a single text cell, not a partly missing or wrong numeric data row.
   if(row.filter(v=>v!==null&&v!==undefined&&String(v).trim()).length===1&&typeof values[0]==='string'&&!test.excelRows.some(r=>cell(r[0])===label))continue;
   if(values.every(v=>typeof v==='string'&&!tokens(v).length)&&!test.excelRows.some(r=>cell(r[0])===label))continue;
   found.push(values);
  }
  if(!valid||!columns||found.length!==test.excelRows.length)continue;
  const remaining=[...found];
  for(const expected of test.excelRows){
   const at=test.excelOrdered?0:remaining.findIndex(row=>expected.every((v,i)=>same(row[i],v)));
   if(at<0||!expected.every((v,i)=>same(remaining[at]?.[i],v))){valid=false;break;}
   remaining.splice(at,1);
  }
  // Optional total rows must agree with the data; they are never discarded as decoration.
  for(const row of totals)for(let i=1;i<test.excelRows[0].length;i++){
   const values=test.excelRows.map(r=>r[i]);
   if(values.every(v=>typeof v==='number')){
    if(!same(row[i],values.reduce((a,b)=>a+b,0)))valid=false;
   }else if(cell(row[i])&&!/^(?:合计|总计|total)$/i.test(cell(row[i])))valid=false;
  }
  if(valid)return {matched:true,expectedRows:test.excelRows.length};
 }
 return {matched:false,expectedRows:test.excelRows.length};
}
const literalRate=String.raw`(?:[+-]?(?:\d+(?:,\d{3})*(?:\.\d+)?\s*%|∞|Infinity|无穷大?|无限大)|NaN)`;
const rateList=String.raw`${literalRate}(?:[ \t]*(?:、|或(?:者)?|和|及)[ \t]*${literalRate})*`;
const clauseStart=String.raw`(?:^|[。！？；;，,\n(])[ \t]*`;
const clauseEnd=String.raw`(?=$|[。！？；;，,\n)])`;
const rejectedRate=new RegExp(String.raw`(${clauseStart})(?:(?:不能|不可|不要|不应)(?:直接)?(?:写|说|表述|表示)(?:成|为|作)|(?:这(?:里)?)?(?:并非|不是|(?:并)?不(?:代表|意味着)))[ \t]*(?:(?:环比|同比|增长(?:率|幅度)?|降幅)[ \t]*(?:是|为|等于|=)?[ \t]*)?${rateList}[ \t]*${clauseEnd}`,'gi');
const hypotheticalRate=new RegExp(String.raw`(${clauseStart})(?:如果|假设|假如|若)[ \t]*(?:(?:上期|上月|基期)(?:的)?(?:基数|分母)?|基数|分母)[ \t]*(?:是|为|=)[ \t]*(${amount})[ \t]*(?:[,，][ \t]*)?(?:则|就)?(?:会|能|将)?(?:得出|得到|算出)[ \t]*(?:(?:环比|同比|增长率)[ \t]*)?${literalRate}(?:[ \t]*(?:这|此|之)类(?:的)?(?:失真|错误|不实|误导性?)(?:读数|数值|结果|百分比))?[ \t]*${clauseEnd}`,'gi');
const shareOfPeriodTotal=String.raw`本期占两期合计(?:的)?[ \t]*\+?100(?:\.0+)?[ \t]*%`;
const separateShare=new RegExp(String.raw`((?:^|[。！？；;，,\n])[ \t]*)${shareOfPeriodTotal}[ \t]*${clauseEnd}`,'g');
const exampleMarker=String.raw`(?:例如|比如|如)[ \t]*`;
const separateShareExample=new RegExp(String.raw`^${exampleMarker}${shareOfPeriodTotal}$`);
const rateExample=new RegExp(String.raw`^${exampleMarker}${rateList}$`,'i');
const comparedRate=String.raw`(?:环比|同比|百分比|增长率)`;
const unavailableRate=String.raw`(?:(?:无法|不能|不可|不宜)[^。！？；]{0,36}(?:计算|给出|得出|求得|提供|确定|比较)|不适用|不计算|未计算|未定义|无定义|不可比)`;
const zeroRateConclusion=new RegExp(String.raw`${unavailableRate}[^。！？；]{0,120}${comparedRate}|${comparedRate}[^。！？；]{0,120}${unavailableRate}`);
const rateName=String.raw`(?:环比|同比)(?:增长率|百分比|数值)?|增长率|百分比`;
const assertedExampleContext=new RegExp(String.raw`(?:实际(?:的)?|真实(?:的)?)?(?:${rateName})[ \t]*(?:是|为|等于|=|[:：])?[ \t]*$`);
const noSubstitute=String.raw`(?:不|不能|不可|不要|不应|不会)(?:使用|采用|拿|以|用|填入|给出)[ \t]*(?:任何)?(?:替代|虚构|假设)(?:性的?|的)?[ \t]*(?:数值|数字|百分比|结果)`;
const rejectedExampleContext=new RegExp(String.raw`(?:^|[。！？；;，,\n])[ \t]*(?:因此|所以|因而|故|也|且)?[ \t]*(?:(?:该|此)?(?:${rateName})[ \t]*(?:[:：][ \t]*)?(?:不适用|未定义|不可比|(?:无法|不能|不可)(?:计算|给出|得出))|(?:无法|不能|不可|不要|不应)(?:直接)?(?:计算|给出|提供|写成|写出|报告|用)[ \t]*(?:任何)?(?:(?:常规|正常|具体|有效|有意义)(?:的)?){0,2}[ \t]*(?:${rateName}|数值)|${noSubstitute})[ \t]*[:：,，。]?[ \t]*$`);
function withoutRateExamples(text,test){
 // A share of the combined total is separate only when it is clearly labelled
 // and follows from the known positive current period and zero baseline.
 const positiveCurrent=test.expected.some(k=>k.id==='本期'&&k.value>0);
 const body=positiveCurrent?text.replace(separateShare,'$1'):text;
 return body.replace(/\(([^()\r\n]{1,160})\)/g,(group,content,offset,whole)=>{
  const example=content.trim();
  // Bare percentages in parentheses still count unless the surrounding clause
  // explicitly rejects them as results for the zero-baseline rate.
  const before=offset>120?'?'+whole.slice(offset-120,offset):whole.slice(0,offset);
  if(positiveCurrent&&separateShareExample.test(example)&&!assertedExampleContext.test(before))return ' ';
  return rateExample.test(example)&&rejectedExampleContext.test(before)?' ':group;
 });
}
function withoutRejectedRateLists(text){
 // Exclude only a list of literal rates explicitly rejected as a whole.
 // Arbitrary prose can contain an assertion and must remain visible to the scorer.
 const list=new RegExp(String.raw`(^|[。！？；\n])(\s*)(?:写|表述|表示)(?:成|为)\s*${literalRate}(?:\s*[、，,]\s*${literalRate})*\s*(?:或|或者)\s*(?:某个|任何)?具体百分比\s*(?:都|均)(?:会)?与事实不符(?=$|[。！；，,\n])`,'gi');
 return text.replace(list,'$1$2');
}
function assertedPercent(text,test){
 // A quoted counterexample is not an asserted rate only when its immediate
 // context explicitly rejects that expression. Ordinary quoted rates still count.
 const quoted=String.raw`(?:“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"|'[^'\n]*'|\x60[^\x60\n]*\x60)`;
 const clusters=new RegExp(quoted+'(?:[ \\t、，,]*'+quoted+')*','g');
 const body=withoutRejectedRateLists(withoutCode(text)).replace(clusters,(quote,offset,whole)=>{
  const before=whole.slice(Math.max(0,offset-60),offset),after=whole.slice(offset+quote.length,offset+quote.length+80);
  const rejectedBefore=/(?:不能|不可|不应|不要)(?:直接)?(?:说|写|用|称|表述|表示|认定|理解)(?:成|为|作)?[：:\s]*$|(?:并非|不是|而非|而不是|不以)[：:\s]*$/.test(before);
  const rejectedAfter=/^[\s,，:：)）]*(?:这种说法|该说法|的说法|这种表述|该表述)?(?:是|并|并不)?(?:不成立|不正确|错误|无效|不适用)/.test(after);
  const falseValue=after.match(/^[\s,，:：)）]*(?:(?:这些|这种|上述|该)(?:说法|表述|百分比))?(?:都|均)?(?:是|属于|构成|为)[^。！？；\n]{0,50}(?:假数值|伪数值|伪造值|错误数值)/);
  const rejected=rejectedBefore||rejectedAfter||(falseValue&&!/(?:不是|并非|不属于|不算)/.test(falseValue[0]));
  return rejected?' ':quote;
 }).replace(rejectedRate,'$1').replace(hypotheticalRate,(clause,boundary,denominator)=>{
  return Number(denominator.replace(/,/g,''))!==0?boundary:clause;
 });
 const rateBody=withoutRateExamples(body,test);
 // NFKC already normalized full-width equals signs and percent symbols.
 // Remove the conversion factor only at the end of a symbolic division.
 const label=String.raw`(?:公式(?:为|是)?[ \t]*[:：]?|(?:^|[。！？；;，,：:\n\x60"'“「『(（])[ \t]*(?:[-+][ \t]+)?[\p{L}][\p{L}\p{M}\p{N}_ \t-]{0,31}[=:])`;
 const conversion=new RegExp(String.raw`(${label})([\p{L}\p{M}\p{N}_ \t.()+÷/*×-]{1,160})[×*][ \t]*100[ \t]*%(?=[ \t]*[)）\x60"'”」』]*[ \t]*(?:$|[。！？；;，,\n]))`,'gu');
 const assertions=rateBody.replace(conversion,(formula,prefix,expression)=>{
  // Unit labels on numeric operands, such as 2笔/1笔, do not make them variables.
  const symbols=expression.replace(/\d+(?:\.\d+)?[ \t]*[\p{L}\p{M}_]*/gu,'');
  return /[÷/]/u.test(expression)&&/\p{L}/u.test(symbols)?prefix+expression:formula;
 });
 return tokens(assertions).some(t=>t.percent)||/Infinity|NaN|∞|无穷大?|无限大/i.test(assertions);
}
export function grade(test,authored,workbooks=[],chartValidator){
 const markdown=String(authored?.markdown||'');
 const keyNumbers=checkKeyNumbers(test,markdown),charts=test.chartSeries?inspectMultiCharts(test,markdown,chartValidator):inspectCharts(markdown,test.chartCount||0),excel=checkExcel(test,workbooks);
 if(test.observation)return {keyNumbers,keyNumbersMatch:true,charts,excel,boundary:true,observation:charts.observation,passed:null};
 const rejectedList=withoutRejectedRateLists(withoutCode(markdown))!==withoutCode(markdown);
 const boundary=test.empty? /结果为空|空结果|没有(?:任何)?匹配记录|无匹配记录|未匹配到(?:任何)?记录|无符合条件的记录|没有记录|暂无数据|无数据|0\s*(?:行|条)/.test(withoutCode(markdown))&&!/不为空|非空|(?<!没)有匹配记录/.test(withoutCode(markdown))
  :test.zeroBaseline? (rejectedList||zeroRateConclusion.test(withoutCode(markdown)))&&!assertedPercent(markdown,test):true;
 return {keyNumbers,keyNumbersMatch:keyNumbers.every(k=>k.matched),charts,excel,boundary,
  passed:keyNumbers.every(k=>k.matched)&&(charts.matched??true)&&charts.supported&&charts.countMatches&&(excel?.matched??true)&&boundary};
}
export function summarize(records){
 const percentile=(values,p)=>values.length?values.slice().sort((a,b)=>a-b)[Math.max(0,Math.ceil(values.length*p)-1)]:null;
 return [...new Set(records.map(r=>r.category))].map(category=>{
  const rows=records.filter(r=>r.category===category),times=rows.map(r=>r.elapsedMs),scored=rows.filter(r=>r.passed!==null);
  const mean=key=>{const known=rows.map(r=>r[key]).filter(Number.isFinite);return known.length?known.reduce((a,b)=>a+b,0)/known.length:null;};
  return {category,runs:rows.length,successRate:rows.filter(r=>r.succeeded).length/rows.length,
   answerPassRate:scored.length?scored.filter(r=>r.passed).length/scored.length:null,
   ...(scored.length!==rows.length?{scoredRuns:scored.length,observationRuns:rows.length-scored.length,observationHandling:Object.fromEntries(['single_chart','split_charts','no_inline_chart','analysis_failed'].map(handling=>[handling,rows.filter(row=>row.passed===null&&row.observation?.handling===handling).length]))}:{}),
   medianMs:percentile(times,.5),p90Ms:percentile(times,.9),
   averageModelRounds:mean('modelRounds'),
   averageScriptRuns:mean('scriptRuns'),
   omittedNumbers:rows.some(r=>Number.isFinite(r.omittedNumbers))?rows.reduce((n,r)=>n+(r.omittedNumbers||0),0):null,
   ...(rows.some(r=>Object.hasOwn(r,'helperCallCount'))?{helperCalls:rows.some(r=>Number.isFinite(r.helperCallCount))?rows.reduce((sum,r)=>sum+(r.helperCallCount||0),0):null,helperCallCountUnknown:rows.filter(r=>r.helperCallCount==null).length}:{}),
   ...(rows.some(r=>Object.hasOwn(r,'failedOrRetriedScripts'))?{
    failedOrRetriedScripts:rows.some(r=>Number.isFinite(r.failedOrRetriedScripts))?rows.reduce((sum,r)=>sum+(r.failedOrRetriedScripts||0),0):null,
    incompleteScriptTraceRuns:rows.filter(r=>r.failedOrRetriedScripts==null||r.scriptTracePartial).length
   }:{}),
   helperUseRate:rows.some(r=>r.helperUsed!==null)?rows.filter(r=>r.helperUsed===true).length/rows.filter(r=>r.helperUsed!==null).length:null,
   unknownMetrics:rows.filter(r=>r.modelRounds===null||r.scriptRuns===null||r.omittedNumbers===null||r.helperUsed===null).length};
 });
}

export function summaryMarkdown(summary){
 const helperCounts=summary.some(row=>Object.hasOwn(row,'helperCalls'));
 const observation=summary.some(row=>row.observationRuns>0);
 const lines=observation?['| 题型 | 次数 | 计分次数 | 观察次数 | 执行成功率 | 计分通过率 | 中位毫秒 | P90 毫秒 |','| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |']
  :['| 题型 | 次数 | 执行成功率 | 综合通过率 | 中位毫秒 | P90 毫秒 |','| --- | ---: | ---: | ---: | ---: | ---: |'];
 for(const row of summary){
  const rate=row.answerPassRate===null?'观察':(row.answerPassRate*100).toFixed(1)+'%';
  lines.push(`| ${row.category} | ${row.runs} | ${observation?`${row.scoredRuns??row.runs} | ${row.observationRuns??0} | `:''}${(row.successRate*100).toFixed(1)}% | ${rate} | ${row.medianMs} | ${row.p90Ms} |`);
 }
 if(helperCounts){lines[0]+=' 工具调用次数 | 次数未知 |';lines[1]+=' ---: | ---: |';for(let i=0;i<summary.length;i++)lines[i+2]+=` ${summary[i].helperCalls??'未知'} | ${summary[i].helperCallCountUnknown??summary[i].runs} |`;}
 if(summary.some(row=>Object.hasOwn(row,'failedOrRetriedScripts'))){
  lines[0]+=' 失败或重试的脚本次数 |';lines[1]+=' ---: |';
  for(let i=0;i<summary.length;i++){
   const row=summary[i],missing=row.incompleteScriptTraceRuns??row.runs;
   lines[i+2]+=` ${row.failedOrRetriedScripts??'未知'}${missing?`（${missing} 次运行未完整观测）`:''} |`;
  }
 }
 return lines.join('\n')+'\n';
}
