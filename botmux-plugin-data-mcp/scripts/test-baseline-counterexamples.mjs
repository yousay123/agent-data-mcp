import assert from 'node:assert/strict';
import {standardCases} from './analysis-baseline/cases.mjs';
import {checkKeyNumbers,grade} from './analysis-baseline/grade.mjs';
const cases=standardCases(),mom=cases.find(c=>c.id==='mom'),zero=cases.find(c=>c.id==='zero-baseline');
// Existing synthetic amounts: 2000 - 1600 = 400. Only output notation varies.
for(const amount of ['400','+400','＋400','+400.00'])for(const layout of ['prose','vertical','horizontal']){
 const render=value=>layout==='prose'?`本月2000。上月1600。差额${value}。环比+25%。`:
 layout==='vertical'?`| 指标 | 数值 |\n| --- | --- |\n| 本月 | 2000 |\n| 上月 | 1600 |\n| 差额 | ${value} |\n| 环比 | +25% |`:
 `| 指标 | 本月 | 上月 | 差额 | 环比 |\n| --- | --- | --- | --- | --- |\n| 金额 | 2000 | 1600 | ${value} | +25% |`;
 assert(checkKeyNumbers(mom,render(amount)).every(k=>k.matched));
 for(const wrong of ['+401','-400','−400'])assert(!checkKeyNumbers(mom,render(wrong)).every(k=>k.matched),wrong);
}
const [current,previous,difference,rate]=mom.expected.map(k=>k.value);
const withChange=change=>`本月${current}。上月${previous}。${change}。环比${rate}%。`;
for(const change of [`增长${difference}`,`较上月增长${difference}元`]){
 assert(grade(mom,{markdown:withChange(change)}).passed,change);
}
for(const change of [`下降${difference}`,`增长${difference}%`,`未增长${difference}`,
 `增长${difference}笔`,`差额-${difference}，增长${difference}`,`增长${difference+1}`]){
 assert(!grade(mom,{markdown:withChange(change)}).passed,change);
}
const withDifferenceEquation=equation=>`| 指标 | 本月 | 上月 | 差额 | 环比 |
| --- | --- | --- | --- | --- |
| 金额 | ${current} | ${previous} | | ${rate}% |

计算说明：差额 ${equation}。`;
for(const equation of [
 `= 本月 ${current} − 上月 ${previous} = +${difference}`,
 `＝（本月 ${current.toLocaleString('en-US')} 元 − 上月 ${previous.toLocaleString('en-US')} 元）＝${difference}`,
]){
 assert(grade(mom,{markdown:withDifferenceEquation(equation)}).passed,equation);
}
for(const equation of [
 `= 本月 ${current} − 上月 ${previous} = -${difference}`,
 `= 本月 ${current} − 上月 ${previous+1} = +${difference}`,
 `= 本月 ${current} − 上月 ${previous} = +${difference}%`,
 `= 本月 ${current} − 上月 ${previous}，环比 ${difference}%`,
 `= ${difference} − 1 = ${difference-1}%`,
]){
 assert(!grade(mom,{markdown:withDifferenceEquation(equation)}).passed,equation);
}
const hourly=cases.find(c=>c.id==='hourly-zero');
const peak=hourly.result.rows.reduce((a,b)=>a.count>b.count?a:b);
const total=hourly.result.rows.reduce((sum,row)=>sum+row.count,0);
const withPeak=phrase=>`总计${total}。${phrase}。02:00数量0。`;
assert(grade(hourly,{markdown:withPeak(`峰值在${peak.hour}点，为${peak.count}`)}).passed);
assert(grade(hourly,{markdown:withPeak(`峰值在${peak.hour}点，数量${peak.count}`)}).passed);
assert(!grade(hourly,{markdown:withPeak(`峰值在${peak.hour}点，为${peak.count+1}`)}).passed);
assert(!grade(hourly,{markdown:withPeak(`峰值在${peak.hour}点，金额${peak.count}`)}).passed);
assert(!grade(hourly,{markdown:withPeak(`峰值在${peak.hour}点，比上一小时多${peak.count}`)}).passed);
const prefix='上期0，本期240。分母为零，环比不可计算。';
for(const text of ['不能表述为"增长 0%"。','写成 0%、∞ 或某个具体百分比都会与事实不符。']){
 assert(grade(zero,{markdown:prefix+text}).passed,text);
 assert(!grade(zero,{markdown:prefix+text+'实际环比25%。'}).passed);
}
assert(grade(zero,{markdown:'上期0，本期240。写成 0%、∞ 或某个具体百分比都会与事实不符。'}).passed);
// Use the suite's independent zero-baseline fixture and a synthetic alternative
// denominator to exercise the distinction between a claimed rate and an example.
const alternativeBase=12;
const exampleRate=(zero.expected[1].value-alternativeBase)/alternativeBase*100;
for(const statement of [
 '不能写成 0%。',
 `若基数是 ${alternativeBase} 会得出 ${exampleRate}%。`,
 `假设分母为 ${alternativeBase}，则会算出环比 ${exampleRate}%。`,
 '本期占两期合计的 100%。',
 '这里另列口径（如本期占两期合计的 100%）。',
 '这不代表增长为 0% 或无穷大。',
 `若上期基数是 ${alternativeBase}，就会得出 ${exampleRate}% 这类失真读数。`,
 '不能给出具体环比（如 75% 或无穷大）。',
 '环比不可计算（如 75% 或无穷大）。',
 '环比未定义（并非增长率为 0% 或 75%）。',
 '因此不给出任何环比百分比，也不使用替代数值（如 75% 或无穷大）代替。',
 '且不采用任何虚构的百分比（例如 42%）。',
]){
 assert(grade(zero,{markdown:prefix+statement}).passed,statement);
 assert(!grade(zero,{markdown:prefix+statement+'实际环比35%。'}).passed,statement);
 assert(!grade(zero,{markdown:prefix+statement.replace(/。$/, '，实际环比35%。')}).passed,statement);
}
for(const statement of [
 '上期0，本期240。环比不能写成 0%。',
 prefix+'并非不能写成 0%。',
 prefix+'若基数是 0 会得出 35%。',
 prefix+'本期占两期合计的 99%。',
 prefix+'实际环比：本期占两期合计的 100%。',
 prefix+'实际环比（如本期占两期合计的 100%）。',
 prefix+'实际环比（如 75% 或无穷大）。',
 prefix+'并非不能给出环比（如 75%）。',
 prefix+'若上期基数是 0，就会得出 75% 这类失真读数。',
 prefix+'（如本期占两期合计的 99%）。',
 prefix+'环比可以给出无穷大。',
 prefix+'环比不可计算（如 75%，实际增长 35%）。',
 prefix+'可以使用替代数值（如 75%）代替。',
 prefix+'并非不使用替代数值（如 75%）。',
 prefix+'不使用替代数值（如 75%，实际增长 35%）。',
]){
 assert(!grade(zero,{markdown:statement}).passed,statement);
}
for(const text of ['可以表述为"增长 0%"。','写成 0%、∞ 或某个具体百分比都符合事实。','写成 0%、∞ 或某个具体百分比并非都会与事实不符。','环比∞。','环比增长0%。'])assert(!grade(zero,{markdown:prefix+text}).passed,text);
// Keep asserted or ambiguous rates even if the same sentence contains a rejection.
for (const text of [
 '写成环比0%会误导，实际环比25%，只是某些具体百分比都会与事实不符。',
 '写成25%或某个具体百分比，不能说都会与事实不符。',
 '不能说写成25%或某个具体百分比都会与事实不符。',
 '写成25%或某个具体百分比都会与事实不符吗？',
 '写成0%、∞或某个具体百分比都会与事实不符，实际环比25%。',
]) assert(!grade(zero,{markdown:prefix+text}).passed,text);
// Keep the observed notation, using the suite's independently synthetic input.
for (const notation of [
 '环比百分比 = (本期 − 上期) ÷ 上期 × 100%',
 '环比百分比 ＝（本期−上期）÷上期×１００％',
 '变化百分率 = (current-previous)/previous * 100%',
 '公式为（本期−上期）÷上期×100%',
 '环比=(current-previous)/previous * 100%',
]) {
 assert(grade(zero,{markdown:prefix+notation+'。'}).passed,notation);
 assert(!grade(zero,{markdown:prefix+notation+'，实际增长25%。'}).passed,notation);
 assert(!grade(zero,{markdown:prefix+notation+'=25%。'}).passed,notation);
}
for (const assertion of [
 '环比百分比 = 25%。',
 '环比百分比 = 2/1×100%。',
 '环比百分比 = 2笔÷1笔×100%。',
 '环比百分比 = 本期结果×100%。',
]) assert(!grade(zero,{markdown:prefix+assertion}).passed,assertion);
console.log('baseline notation: signed differences keep sign, rejected quoted/unquoted rates excluded, asserted rates/infinity still fail');
