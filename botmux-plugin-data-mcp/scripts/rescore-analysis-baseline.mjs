import { loadHostChart } from './analysis-baseline/host-chart.mjs';
import { rescoreRun } from './analysis-baseline/rescore.mjs';
try{
 const args={};
 for(let i=2;i<process.argv.length;i++){
  const flag=process.argv[i],value=process.argv[++i];
  if(!['--run','--output','--host-root'].includes(flag)||!value||value.startsWith('--')||args[flag])throw Error('evaluation_arguments');
  args[flag]=value;
 }
 if(!args['--run'])throw Error('evaluation_arguments');
 const chartValidator=args['--host-root']?await loadHostChart(args['--host-root']):undefined;
 const result=rescoreRun(args['--run'],{...(args['--output']?{outputRoot:args['--output']}:{}),chartValidator});
 console.log(JSON.stringify({completed:true,mode:'rescore_only',folder:result.folder,runs:result.records.length,summary:result.summary}));
}catch(error){
 console.error(/^evaluation_[a-z_]+$/.test(error?.message)?error.message:'evaluation_rescore_failed');process.exitCode=1;
}
