#!/usr/bin/env node
// A local, offline Ego SDK surface. Execute the dashboard's real browser program,
// page modules and private ready socket against Chromium and repository HTML.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');

async function main(){
  const dir=process.env.MANAGED_BRIDGE_FIXTURE;
  assert.ok(dir && process.env.PLAYWRIGHT_PATH);
  assert.deepEqual(process.argv.slice(2),['nodejs']);
  const get=name=>path.join(dir,name);
  const url='https://ad.oceanengine.com/ad/web/std/manage?aadvid=0011';
  const html=fs.readFileSync(path.join(process.cwd(),'tests/fixtures/amount-editor.html'),'utf8');
  const source=fs.readFileSync(0,'utf8');
  const browser=await require(process.env.PLAYWRIGHT_PATH).chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking']});
  try{
    const ctx=await browser.newContext({offline:true,serviceWorkers:'block'});
    await ctx.route('**/*',r=>r.request().url()===url?r.fulfill({contentType:'text/html; charset=utf-8',body:html}):r.abort());
    const tab=await ctx.newPage();tab.setDefaultTimeout(15000);
    await tab.addInitScript(saved=>{sessionStorage.saved??=saved;},fs.readFileSync(get('amounts'),'utf8'));
    await tab.goto(url);
    // Headless macOS may throttle animation frames in another process's window.
    // Verify a stable, unobscured target on this fixed viewport, then use a real
    // Chromium mouse move and check the resulting native :hover on the same node.
    async function hover(sel) {
      const loc=tab.locator(sel);
      assert.equal(await loc.count(),1);
      const node=await loc.elementHandle();
      const point=el=>{
        const box=el.getBoundingClientRect(),x=box.x+box.width/2,y=box.y+box.height/2;
        if (!el.isConnected || box.width<=0 || box.height<=0 || getComputedStyle(el).visibility!=='visible' ||
            !el.contains(document.elementFromPoint(x,y))) throw Error('离线悬停对象不可见或被其他控件遮挡');
        return {x,y};
      };
      try {
        const first=await node.evaluate(point);
        await new Promise(resolve=>setTimeout(resolve,35));
        const second=await node.evaluate(point);assert.deepEqual(second,first);
        await tab.mouse.move(second.x,second.y);
        assert.ok(await node.evaluate(el=>el.isConnected && el.matches(':hover')));
      } finally {await node.dispose();}
    }
    const page={label:'p1',url:()=>tab.url(),hover,fill:(sel,v)=>tab.locator(sel).fill(v),
      click:sel=>tab.locator(sel).click(),press:(sel,v)=>tab.locator(sel).press(v),
      evaluate:async(fn,arg)=>{
        if(arg?.managed?.op==='refresh' && fs.existsSync(get('lose-read')))throw Error('合成页面刷新失败');
        const result=await tab.evaluate(fn,arg);
        if(arg?.managed?.op==='commit' && result?.ok){
          const state=await tab.evaluate(()=>({saved:sessionStorage.saved,events:JSON.parse(sessionStorage.events||'[]')}));
          fs.writeFileSync(get('amounts'),state.saved);fs.appendFileSync(get('clicks'),state.events.filter(x=>x.startsWith('commit:')).join('\n')+'\n');
          if(fs.existsSync(get('crash-after-click'))){
            await browser.close();
            process.exit(71);
          }
        }
        return result;
      }};
    const sdk={tabs:async()=>[{label:'p1',openedBy:'agent',url}],page:()=>page};
    const AsyncFunction=Object.getPrototypeOf(async()=>{}).constructor;
    await new AsyncFunction('listTaskSpaces','taskSpace','claimTaskSpace','takeOverTaskSpace',source)(
      async()=>[{id:4,name:'离线控制空间',ownership:'agent'}],async()=>sdk);
  } finally{await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
