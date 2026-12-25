import net from 'node:net';
import {parseProjection} from './gateway.mjs';
import {requireApplication} from './applications.mjs';

const sockets=new Map([
  ['orgalpha','/run/oe-core-grant-orgalpha.sock'],
  ['orgbravo','/run/oe-core-grant-orgbravo.sock']
]);
const maxBytes=16384,timeoutMs=3000;
const unavailable=()=>Object.assign(new Error('projected grant unavailable'),{status:503});

export async function readProjected(tenant,app){
  requireApplication(tenant,app);
  return (await readProjection(sockets.get(tenant),app)).access_token;
}

export async function readProjection(path,app){
  if(!path)throw unavailable();
  let socket;
  try{
    socket=net.createConnection({path,signal:AbortSignal.timeout(timeoutMs)});
    const chunks=[];
    let size=0;
    for await(const chunk of socket){
      size+=chunk.length;
      if(size>maxBytes)break;
      chunks.push(chunk);
    }
    if(size<=maxBytes){
      const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size));
      return parseProjection(text,app);
    }
  }catch{
    // The caller only gets a generic availability error, even for malformed data.
  }finally{socket?.destroy()}
  throw unavailable();
}
