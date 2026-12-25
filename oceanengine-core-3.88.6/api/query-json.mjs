function requireValue(ok){if(!ok)throw Object.assign(new Error('Invalid JSON'),{status:400})}

export function parseBody(text,strictIntegers=false){
  // JSON.parse collapses duplicate keys. Check escaped keys at each nesting
  // level before interpreting a tenant, date, account, or filter.
  const stack=[];
  for(const [token] of text.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}\[\]]/gu)){
    if(token==='{'||token==='['){requireValue(stack.length<12);stack.push(new Set())}
    else if(token==='}'||token===']')stack.pop();
    else if(token.endsWith(':')){
      const key=JSON.parse(token.slice(0,-1)),seen=stack.at(-1);
      requireValue(seen&&!seen.has(key)&&!['__proto__','constructor','prototype'].includes(key));seen.add(key);
    }
  }
  return JSON.parse(text,(k,v,ctx)=>{
    if(typeof v!=='number')return v;
    requireValue(/^(0|[1-9]\d*)$/.test(ctx.source));
    if (Number.isSafeInteger(v)) return v;
    requireValue(!strictIntegers);
    return ctx.source;
  });
}
