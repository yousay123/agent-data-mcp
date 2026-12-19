const blocks=markdown=>[...String(markdown||'').matchAll(/```(?:vega-lite|vegalite)[ \t]*\r?\n([\s\S]*?)\r?\n```/g)].map(match=>match[1]);
function dimension(value,expected){
 const text=String(value??'').normalize('NFKC').trim();
 if(expected.some(p=>p.dimension===text))return text;
 for(const point of expected){
  const date=String(point.dimension).match(/^(\d{4})-(\d\d)-(\d\d)$/);if(!date)continue;
  const [,y,m,d]=date;
  if([`${y}/${m}/${d}`,`${y}年${+m}月${+d}日`,`${+m}月${+d}日`,`${m}-${d}`].includes(text))return point.dimension;
  if(/^\d{4}-\d\d-\d\dT/.test(text)){
   const parsed=new Date(text);if(Number.isFinite(+parsed)&&parsed.toISOString()===point.dimension+'T00:00:00.000Z')return point.dimension;
  }
 }
 return text;
}
export function inspectMultiCharts(test,markdown,validator){
 if(typeof validator?.convert!=='function')throw Error('evaluation_host_chart_required');
 const converted=blocks(markdown).map(body=>validator.convert(body));
 const native=converted.filter(result=>result.ok).map(result=>result.element.chart_spec);
 const common={count:converted.length,supported:converted.every(result=>result.ok),countMatches:converted.length===1,
  nativeAccepted:native.length,nativeDegraded:converted.length-native.length};
 if(test.observation){
  const plain=String(markdown).replace(/```[\s\S]*?```/g,'');
  const images=[...plain.matchAll(/!\[[^\]\n]*\]\([^\)\n]+\)/g)].length,total=converted.length+images;
  return {...common,observation:{handling:total>1?'split_charts':total===1?'single_chart':'no_inline_chart',
   nativeChartCount:converted.length,inlineImageCount:images,scaleExplanationDetected:/(?:量级|数量级|尺度|量纲|单位|差距|悬殊)/.test(plain),chartCount:total,nativeAccepted:native.length}};
 }
 let seriesMatch=false,dataPointsMatch=false,legendNamesMatch=false,markMatch=false,layoutLimitations=[];
 if(native.length===1&&converted.length===1){
  const chart=native[0],series=chart.seriesField;
  const categoryAxis=chart.direction==='horizontal'?chart.yField:chart.xField,value=chart.direction==='horizontal'?chart.xField:chart.yField;
  const category=Array.isArray(categoryAxis)?categoryAxis.find(field=>field!==series):categoryAxis;
  const rows=chart.data?.values||[],names=new Set(rows.map(row=>row[series]));
  seriesMatch=typeof series==='string'&&names.size===test.chartSeries.metrics.length&&test.chartSeries.metrics.every(name=>names.has(name));
  legendNamesMatch=seriesMatch&&chart.legends?.visible===true;
  markMatch=chart.type===test.chartSeries.mark;
  const remaining=rows.map(row=>({dimension:dimension(row[category],test.chartSeries.points),metric:row[series],value:row[value]}));
  dataPointsMatch=typeof category==='string'&&typeof value==='string'&&remaining.length===test.chartSeries.points.length;
  if(dataPointsMatch)for(const expected of test.chartSeries.points){
   const at=remaining.findIndex(point=>point.dimension===expected.dimension&&point.metric===expected.metric&&typeof point.value==='number'&&point.value===expected.value);
   if(at<0){dataPointsMatch=false;break;}remaining.splice(at,1);
  }
  // The present host maps color to seriesField but supplies no grouped category
  // axis/stack:false. VChart 1.6 defaults this bar to stacking. Record the host
  // limitation, never mark otherwise-correct series/points wrong for the layout.
  if(chart.type==='bar'&&!(chart.stack===false&&Array.isArray(categoryAxis)&&categoryAxis.includes(series)))layoutLimitations=['host_bar_side_by_side_unavailable'];
 }
 return {...common,markMatch,seriesMatch,dataPointsMatch,legendNamesMatch,layoutLimitations,
  matched:common.supported&&common.countMatches&&markMatch&&seriesMatch&&dataPointsMatch&&legendNamesMatch};
}
