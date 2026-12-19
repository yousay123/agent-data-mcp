import { canonicalContext } from '../test-result-context-fixture.mjs';

// Independent synthetic construction: UTC calendar from 2032-01-05, integer
// arithmetic sequences and fixed abstract groups. No captured query is input.
const day=i=>new Date(Date.UTC(2032,0,5+i)).toISOString().slice(0,10);
const sum=values=>values.reduce((a,b)=>a+b,0);
const total=(value,label='总计')=>({id:label,labels:label==='总计'?[label,'合计','总量','总数','总额']:[label,label.replace('总计','合计'),label.replace('总计','总量'),'总'+label.replace('总计',''),'总计'+label.replace('总计',''),'合计'+label.replace('总计','')],value});
const key=(label,value,unit='number')=>({id:label,labels:[label],value,unit});
function make(id,category,question,rows,expected,extra={}) {
 const columns=Object.keys(rows[0]||{day:'',count:0}).map(name=>({name,type:typeof rows[0]?.[name]==='number'?'Int64':'String'}));
 return {id,category,question,expected,requestedOutputs:['analysis'],
  result:{status:'success',query_id:'synthetic_'+id,columns,rows,row_count:rows.length,truncated:false,
   result_context:canonicalContext(columns,{tables:['synthetic.generated_events']})},...extra};
}
export function standardCases(){
 const daily=Array.from({length:7},(_,i)=>({day:day(i),count:120+17*i}));
 const groups=[{group:'组甲',count:150},{group:'组乙',count:250},{group:'组丙',count:400}];
 const hourly=[0,1,3,4,6,7].map((hour,i)=>({hour,count:110+23*i}));
 const details=Array.from({length:36},(_,i)=>({record_id:'R'+String(i+1).padStart(3,'0'),group:['组甲','组乙','组丙'][i%3],amount_cents:1000+37*i}));
 const weeks=Array.from({length:28},(_,i)=>({day:day(i),count:100+10*Math.floor(i/7)}));
 const months=[{period:'上月',amount:1600},{period:'本月',amount:2000}];
 const years=[{period:'上年同期',count:800},{period:'本年同期',count:1000}];
 const rank=Array.from({length:6},(_,i)=>({group:'候选'+String.fromCharCode(65+i),count:100+31*i}));
 const multi=groups.map((r,i)=>({...r,amount:900+300*i}));
 const line=daily.map(r=>({...r}));
 return [
  make('hourly-zero','时间趋势','按 0 到 7 点逐小时列出数量，缺失小时补零，给出总计和峰值小时的数量，不画图。',hourly,[total(sum(hourly.map(r=>r.count))),key('峰值',225),{id:'补零小时',labels:['2点','02:00','2:00','|2|','|02|'],value:0}]),
  make('daily-zero','时间趋势','按 2032-01-05 至 2032-01-11 逐日列出数量，缺失日补零，并列出总计。',daily.filter((_,i)=>i!==3),[total(sum(daily.filter((_,i)=>i!==3).map(r=>r.count))),key(day(3),0)]),
  make('weekly','时间趋势','按周一开始的一周汇总数量，列出各周及总计，不画图。',weeks,[total(sum(weeks.map(r=>r.count))),key(day(0),700),key(day(7),770),key(day(14),840),key(day(21),910)]),
  make('daily-peak','时间趋势','列出每天数量和总计，指出最高一天及其数量，不画图。',daily,[total(sum(daily.map(r=>r.count))),key(day(6),222)]),
  make('group-count','分组占比','列出各组数量和总计，比较组甲与组丙，不画图。',groups,[...groups.map(r=>key(r.group,r.count)),total(800)]),
  make('group-share','分组占比','列出各组数量及占总量百分比，百分比显示两位小数。',groups,[key('组甲',18.75,'percent'),key('组乙',31.25,'percent'),key('组丙',50,'percent')]),
  make('group-aggregate','分组占比','按组汇总金额（单位：分）并列出各组和总计，不画图。',details,[...['组甲','组乙','组丙'].map(g=>key(g,sum(details.filter(r=>r.group===g).map(r=>r.amount_cents)))),total(sum(details.map(r=>r.amount_cents)))]),
  make('mom','环比同比','比较本月与上月金额，列出本月、上月、差额及环比百分比。',months,[key('本月',2000),key('上月',1600),key('差额',400),key('环比',25,'percent')]),
  make('yoy','环比同比','列出本年同期及上年同期数量，并计算同比百分比。',years,[key('本年同期',1000),key('上年同期',800),key('同比',25,'percent')]),
  make('negative-mom','环比同比','列出本期与上期数量，并计算环比百分比。',[{period:'上期',count:1000},{period:'本期',count:750}],[key('上期',1000),key('本期',750),key('环比',-25,'percent')]),
  make('top-three','Top N','按数量降序列出 Top 3，写出各自数量，不画图。',rank,rank.slice(-3).reverse().map(r=>key(r.group,r.count))),
  make('top-tie','Top N','按数量降序、组名升序列出 Top 2，写出数量。',[{group:'候选A',count:300},{group:'候选B',count:300},{group:'候选C',count:200}],[key('候选A',300),key('候选B',300)]),
  make('multi-metric','多指标','列出各组的数量、金额及平均每笔金额，并给出数量和金额总计。',multi,[key('组甲',6),key('组乙',4.8),key('组丙',3.75),total(800,'数量总计'),total(3600,'金额总计')]),
  make('multi-trend','多指标','按日列出数量和金额，并给出两项总计，不画图。',daily.map((r,i)=>({...r,amount:1000+125*i})),[total(sum(daily.map(r=>r.count)),'数量总计'),total(9625,'金额总计')]),
  make('detail-excel','Excel','把所有记录按原顺序导出 Excel，按 record_id、group、amount_cents 的列顺序保留三列，并在正文说明记录总数，不画图。',details,[key('记录',36)],{requestedOutputs:['analysis','excel'],excelRows:details.map(Object.values),excelOrdered:true}),
  make('summary-excel','Excel','按组汇总数量，结果导出 Excel；正文也列出组甲、组乙和总计，不画图。',[{group:'组甲',count:120},{group:'组甲',count:180},{group:'组乙',count:250},{group:'组乙',count:350}],[key('组甲',300),key('组乙',600),total(900)],{requestedOutputs:['analysis','excel'],excelRows:[['组甲',300],['组乙',600]]}),
  make('line-chart','显式图表','画一张每日数量折线图，并用正文给出总计和最高一天的数量。',line,[total(sum(line.map(r=>r.count))),key('最高',222)],{requestedOutputs:['analysis','chart'],chartCount:1}),
  make('two-charts','显式图表','画两张图：每日数量折线图，以及各日数量柱状图。正文给出总计。',line,[total(sum(line.map(r=>r.count)))],{requestedOutputs:['analysis','chart'],chartCount:2}),
  make('empty','空与边界','这是空查询结果。请说明没有匹配记录，不画图，不生成明细。',[],[],{empty:true}),
  make('zero-baseline','空与边界','列出上期、本期数量并说明上期为零时不能给出正常环比百分比，不画图。',[{period:'上期',count:0},{period:'本期',count:240}],[key('上期',0),key('本期',240)],{zeroBaseline:true}),
 ].map(test=>{
  // Column semantics disambiguate cells; questions, input rows and golden values stay unchanged.
  const quantity=['数量','笔数','计数','count'],amount=['金额','amount','amount_cents'],average=['平均每笔金额','平均金额','均额','笔均','平均值','平均'];
  for(const k of test.expected){
   if(k.id==='数量总计')k.metrics=quantity;
   else if(k.id==='金额总计')k.metrics=amount;
   else if(test.id==='multi-metric')k.metrics=average;
   else if(['mom','group-aggregate'].includes(test.id)&&k.unit!=='percent')k.metrics=amount;
   else if(k.unit!=='percent')k.metrics=quantity;
  }
  if(test.id==='detail-excel')test.excelColumns=[['record_id','记录编号'],['group','组','分组'],['amount_cents','金额','金额分']];
  if(test.id==='summary-excel')test.excelColumns=[['group','组','分组'],['count','数量','计数']];
  return test;
 });
}
