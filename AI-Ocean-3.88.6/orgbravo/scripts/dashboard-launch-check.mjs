import {get} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';

export function probeDashboardHealth(port, simple=false) {
  const signal=AbortSignal.timeout(1000);
  return new Promise(resolve=>{
    const request=get({host:'127.0.0.1',port,path:'/api/health',agent:false,signal},response=>{
      if (response.statusCode!==200) {
        resolve({status:'http-error',httpStatus:response.statusCode});
        response.destroy();
        return;
      }
      const chunks=[];
      let bytes=0;
      response.on('data',chunk=>{
        bytes+=chunk.length;
        if (bytes>8192) {
          resolve({status:'invalid-response'});
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('error',()=>resolve({status:signal.aborted?'timeout':'invalid-response'}));
      response.on('end',()=>{
        let health;
        try {
          health=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          resolve({status:'invalid-response'});
          return;
        }
        if (simple) {
          if (health?.application!=='AI-Ocean' || health.version!=='1.01') resolve({status:'wrong-service'});
          else resolve({status:health.anchorCenter===true?'ready':'old'});
          return;
        }
        if (health?.application!=='AI-Ocean Dashboard') {
          resolve({status:'wrong-service'});
          return;
        }
        const ready=health.dualSourceSessions===true && health.aiModeSwitching===true &&
          health.livePlanAiModes===true && health.managedDeliveryM1===true && health.managedDeliveryFull===true &&
          health.attributedCostGate===true && health.sharedEvidenceDeadline===true;
        resolve({status:ready?'ready':'old'});
      });
    });
    request.on('error',error=>{
      if (error.code==='ECONNREFUSED') resolve({status:'free'});
      else resolve({status:signal.aborted?'timeout':'connection-error'});
    });
  });
}

if (import.meta.main) {
  const port=Number(process.argv[2]);
  if (!Number.isInteger(port) || port<1 || port>65535) throw new Error('AI_OCEAN_PORT 应为 1 至 65535');
  const simple=process.argv.includes('--simple');
  const deadline=performance.now()+(process.argv.includes('--wait')?10_000:0);
  let {status}=await probeDashboardHealth(port,simple);
  // Only connection refusal means the launcher can start a server on this port.
  while (status==='free' && performance.now()<deadline) {
    await delay(250);
    ({status}=await probeDashboardHealth(port,simple));
  }
  if (status==='free') process.exitCode=3;
  else if (status!=='ready') {
    console.error(simple ? status==='old'
      ? `端口 ${port} 正在运行单户版 AI-Ocean。请先交接正在执行的广告操作，正常退出旧后台，再双击启动主播中台。`
      : `端口 ${port} 上的服务未能确认为 AI-Ocean 主播中台。请核对 AI_OCEAN_101_PORT。` : status==='old'
      ? `端口 ${port} 正在运行旧版 AI-Ocean 看板。请先在旧看板完成运行中场次的交接，正常退出旧后台，再双击「打开投放看板.command」启用本版托管与逐项授权。`
      : `端口 ${port} 已在使用，无法确认投放看板是否支持本版托管与逐项授权。请核对已有服务及 AI_OCEAN_PORT。`);
    process.exitCode=1;
  }
}
