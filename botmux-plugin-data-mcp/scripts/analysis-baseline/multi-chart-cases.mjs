import { canonicalContext } from '../test-result-context-fixture.mjs';

// Independent synthetic data: six UTC days in 2033, arithmetic sequences,
// abstract groups. The original twenty cases are deliberately not imported here.
const day=i=>new Date(Date.UTC(2033,3,3+i)).toISOString().slice(0,10);
const sum=values=>values.reduce((a,b)=>a+b,0);
function make(id,question,rows,dimension,metrics,mark,observation=false){
 const columns=Object.keys(rows[0]).map(name=>({name,type:typeof rows[0][name]==='number'?'Int64':'String'}));
 return {id,category:'多指标同图',question,requestedOutputs:['analysis','chart'],
  result:{status:'success',query_id:'synthetic_'+id,columns,rows,row_count:rows.length,truncated:false,
   result_context:canonicalContext(columns,{tables:['synthetic.multi_metric_events']})},
  expected:observation?[]:metrics.map(metric=>{const stem=metric.replace(/数$/,'');return {id:metric+'总计',labels:[metric+'总计',stem+'总计',metric+'合计',stem+'合计',stem+'总数','总'+metric,metric],metrics:[metric],value:sum(rows.map(row=>row[metric]))};}),
  chartCount:1,observation,
  chartSeries:{dimension,metrics,mark,points:rows.flatMap(row=>metrics.map(metric=>({dimension:row[dimension],metric,value:row[metric]})))}};
}
export function multiChartCases(){
 const two=Array.from({length:6},(_,i)=>({'日期':day(i),'注册数':160+13*i,'激活数':140+11*i}));
 const three=Array.from({length:6},(_,i)=>({'日期':day(i),'注册数':170+12*i,'激活数':150+10*i,'复访数':130+8*i}));
 const groups=Array.from({length:5},(_,i)=>({'分组':'组'+String.fromCharCode(65+i),'提交数':140+17*i,'完成数':115+13*i}));
 const different=Array.from({length:6},(_,i)=>({'日期':day(i),'订单数':220+19*i,'金额':42000+2300*i}));
 return [
  make('multi-chart-two-lines','在一张折线图中展示每天的注册数和激活数，每个指标一条线，图例使用指标名；正文给出两项总计。',two,'日期',['注册数','激活数'],'line'),
  make('multi-chart-three-lines','在一张折线图中展示每天的注册数、激活数和复访数，每个指标一条线，图例使用指标名；正文给出三项总计。',three,'日期',['注册数','激活数','复访数'],'line'),
  make('multi-chart-group-bars','画一张柱状图，按组并排对比提交数和完成数，图例使用指标名；正文给出两项合计。',groups,'分组',['提交数','完成数'],'bar'),
  make('multi-chart-scale-observation','请把每天的订单数和金额画在同一张图中，说明你的展示选择。',different,'日期',['订单数','金额'],'line',true),
 ];
}
