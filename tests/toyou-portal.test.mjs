import assert from 'node:assert/strict';
import { toyouPortal } from '../src/connectors/toyou-portal.js';
const b64=(o)=>Buffer.from(JSON.stringify(o)).toString('base64url');
const token=`${b64({alg:'none'})}.${b64({'merchant-id':'SECRET-MERCHANT-ID-123456789',aud:'merchant',scope:'orders',iat:100,exp:3700})}.sig`;
let calls=[];
globalThis.fetch=async(url,opts={})=>{calls.push({url:String(url),headers:opts.headers});
  if(String(url).includes('/publicorders/')) return new Response(JSON.stringify({message:'not found'}),{status:404,headers:{'content-type':'application/json'}});
  return new Response(JSON.stringify({code:'FORBIDDEN',message:'merchant 123456789 denied'}),{status:403,headers:{'content-type':'application/json',server:'cloudflare','cf-ray':'x'}});};
let r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,false); assert.equal(r.reason,'orders_http_403'); // not masked by publicorders 404
assert.equal(calls[0].url,'https://app.toyou.delivery/delivery/v1/merchant/orders');
assert.deepEqual(Object.keys(calls[0].headers).sort(),['Accept','Authorization']);
assert.ok(calls.some(c=>c.url==='https://app.toyou.delivery/publicorders/v1/orders'));
assert.ok(!r.detail.includes('SECRET-MERCHANT-ID')); assert.ok(!r.detail.includes(token)); assert.ok(!r.detail.includes('123456789'));
assert.ok(r.detail.includes('delivery_no_params_browser_merchant_id')); assert.ok(r.detail.includes('FORBIDDEN'));
// success via exact old form
calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push(String(url)); return new Response(JSON.stringify({content:[{id:'o1',totalPrice:10,status:'delivered'}]}),{status:200,headers:{'content-type':'application/json'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,true); assert.equal(r.orders.length,1); assert.equal(calls.length,1);
console.log('toyou-portal tests ok');
// new candidate routes are tried and a reports-route success is used
calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push(String(url));
  if(String(url).includes('/merchant-reports/')) return new Response(JSON.stringify({orders:[{id:'r1',total:25,status:'completed'}]}),{status:200,headers:{'content-type':'application/json'}});
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,true); assert.equal(r.orders[0].platform_order_id,'r1');
assert.ok(calls.some(u=>u.includes('/delivery/v2/merchant/orders')));
console.log('toyou-portal candidate-route tests ok');

// 2026-12-19 extra shapes are attempted; success on /delivery/v1/orders is used
calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push({url:String(url),headers:opts.headers});
  if(String(url)==='https://app.toyou.delivery/delivery/v1/orders') return new Response(JSON.stringify([{id:'d1',total:40,status:'delivered'}]),{status:200,headers:{'content-type':'application/json'}});
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,true); assert.equal(r.orders[0].platform_order_id,'d1');
assert.ok(calls.some(c=>c.url.includes('/publicorders/v1/orders?from-date-time='))===false); // stopped at success
console.log('toyou-portal extra-shape tests ok');

// Live 2026-12-19: POST /delivery/v2/merchant/orders is order CREATION.
// The pull ladder must never POST (login aside): assert every attempt is GET,
// including merchant-reports sub-paths.
calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push({url:String(url),method:opts.method||'GET'});
  if(String(url).includes('/merchant-reports/')) return new Response(JSON.stringify({message:'No static resource'}),{status:501,headers:{'content-type':'application/json'}});
  if(String(url).includes('/publicorders/')) return new Response('{}',{status:404,headers:{'content-type':'application/json'}});
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
globalThis.WebSocket=class{constructor(){setTimeout(()=>this.onmessage&&this.onmessage({data:'ERROR\nmessage:Access is denied\n\n\0'}),0);}send(){}close(){}};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,false); assert.equal(r.reason,'orders_http_403');
assert.ok(calls.filter(c=>c.method!=='GET').every(c=>/\/(search|filter|list)$/.test(c.url)),'only search/filter/list probes may POST, never create routes');
assert.ok(!calls.some(c=>c.method==='POST'&&c.url.endsWith('/delivery/v2/merchant/orders')),'create route never POSTed');
for(const u of ['/merchant-reports/v1/merchant/orders','/merchant-reports/orders','/merchant-reports/v1/reports/orders'])
  assert.ok(calls.some(c=>c.url==='https://app.toyou.delivery'+u),u);
assert.ok(r.detail.includes('websocket_stomp_notifications'));
assert.ok(r.detail.includes('stomp_access_denied'));
assert.ok(!r.detail.includes('SECRET-MERCHANT-ID')); assert.ok(!r.detail.includes(token));
console.log('toyou-portal read-only ladder tests ok');

// STOMP websocket: CONNECTED -> SUBSCRIBE notifications-{merchantId};
// a MESSAGE carrying orders is used as the pull result.
let sent=[]; let wsUrl='';
globalThis.WebSocket=class{
  constructor(u){wsUrl=u;setTimeout(()=>this.onopen&&this.onopen(),0);}
  send(f){sent.push(f); if(f.startsWith('CONNECT')) setTimeout(()=>this.onmessage&&this.onmessage({data:'CONNECTED\nversion:1.2\n\n\0'}),0);
    if(f.startsWith('SUBSCRIBE')&&f.includes('destination:notifications-'))
      setTimeout(()=>this.onmessage&&this.onmessage({data:'MESSAGE\ndestination:notifications-x\n\n'+JSON.stringify({orders:[{id:'w1',total:70,status:'delivered'}]})+'\0'}),0);}
  close(){}};
calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push(String(url));
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,true); assert.equal(r.orders[0].platform_order_id,'w1');
assert.ok(wsUrl.startsWith('wss://app.toyou.delivery/websocket/ws?access_token=Bearer%20'));
assert.ok(sent.some(f=>f.startsWith('CONNECT')));
assert.ok(sent.some(f=>f.includes('destination:notifications-SECRET-MERCHANT-ID-123456789')));
assert.ok(sent.every(f=>!f.startsWith('SEND')),'never SEND on the socket');
assert.ok(!r.detail.includes('SECRET-MERCHANT-ID')); assert.ok(!r.detail.includes(token));
console.log('toyou-portal websocket stomp tests ok');

// STOMP auth variants: query-token connections are denied, but CONNECT
// with Authorization header is accepted and MESSAGE orders are used.
// Also: y-auth roles are logged (names only) for the 403 analysis.
const token2=`${b64({alg:'none'})}.${b64({'merchant-id':'SECRET-MERCHANT-ID-123456789','y-auth':'MERCHANT,MERCHANT_PORTAL_REPORTS',iat:100,exp:3700})}.sig`;
sent=[];
globalThis.WebSocket=class{
  constructor(u){this.u=u;setTimeout(()=>this.onopen&&this.onopen(),0);}
  send(f){sent.push(f);
    if(f.startsWith('CONNECT')){
      if(f.includes('Authorization:Bearer ')) setTimeout(()=>this.onmessage&&this.onmessage({data:'CONNECTED\nversion:1.2\n\n\0'}),0);
      else setTimeout(()=>this.onmessage&&this.onmessage({data:'ERROR\nmessage:Access is denied\n\n\0'}),0);
    }
    if(f.startsWith('SUBSCRIBE'))
      setTimeout(()=>this.onmessage&&this.onmessage({data:'MESSAGE\n\n'+JSON.stringify({orders:[{id:'w2',total:55,status:'delivered'}]})+'\0'}),0);}
  close(){}};
calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push(String(url));
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token2}});
assert.equal(r.ok,true); assert.equal(r.orders[0].platform_order_id,'w2');
assert.ok(r.detail.includes('auth_connect_authorization_bearer'));
assert.ok(r.detail.includes('MERCHANT_PORTAL_REPORTS'));
assert.ok(sent.every(f=>!f.startsWith('SEND')),'never SEND on the socket');
assert.ok(!r.detail.includes('SECRET-MERCHANT-ID')); assert.ok(!r.detail.includes(token2));
console.log('toyou-portal stomp auth-variant tests ok');

// Token variants: base token y-auth has no orders role; a scope variant
// mints broader y-auth and its orders call succeeds. Password must only
// ever go to the official authtoken endpoint; detail logs role names only.
const broadToken=`${b64({alg:'none'})}.${b64({'merchant-id':'SECRET-MERCHANT-ID-123456789','y-auth':'MERCHANT,MERCHANT_ORDERS',iat:100,exp:3700})}.sig`;
let posts=[];
globalThis.WebSocket=class{constructor(){setTimeout(()=>this.onmessage&&this.onmessage({data:'ERROR\nmessage:Access is denied\n\n\0'}),0);}send(){}close(){}};
globalThis.fetch=async(url,opts={})=>{
  const u=String(url);
  if(opts.method==='POST'){ posts.push({url:u,body:JSON.parse(opts.body)});
    if(JSON.parse(opts.body).scope==='MERCHANT_ORDERS')
      return new Response(JSON.stringify({authToken:'Bearer '+broadToken}),{status:200,headers:{'content-type':'application/json'}});
    return new Response(JSON.stringify({authToken:'Bearer '+token2}),{status:200,headers:{'content-type':'application/json'}}); }
  if((opts.headers||{}).Authorization==='Bearer '+broadToken)
    return new Response(JSON.stringify([{id:'t1',total:90,status:'delivered'}]),{status:200,headers:{'content-type':'application/json'}});
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
r=await toyouPortal().fetchOrders({username:'m@example.com'},{session:{authToken:token2},readSecret:async()=>'pw-test'});
assert.equal(r.ok,true); assert.equal(r.orders[0].platform_order_id,'t1');
assert.ok(posts.length>=1 && posts.filter(x=>x.body.password).every(x=>x.url==='https://app.toyou.delivery/catalog/v1/merchantuser/authtoken'),'password only to official login endpoint');
assert.ok(r.detail.includes('token_variant_scope_merchant_orders'));
assert.ok(r.detail.includes('MERCHANT_ORDERS'));
assert.ok(!r.detail.includes('pw-test')); assert.ok(!r.detail.includes(broadToken));
assert.ok(!r.detail.includes('SECRET-MERCHANT-ID'));
console.log('toyou-portal token-variant tests ok');

// Reports probe: candidate reports/invoices routes under both prefixes,
// GET only, status + keys only in detail (no values/secrets).
calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push({url:String(url),method:opts.method||'GET'});
  if(String(url).includes('/merchant-reports/')) return new Response(JSON.stringify({code:'NOT_FOUND',message:'secret-value-999999'}),{status:501,headers:{'content-type':'application/json'}});
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,false); assert.equal(r.reason,'orders_http_403');
assert.ok(calls.filter(c=>c.url.includes('/merchant-reports/v1/sales')||c.url.includes('/reports/v1/')).every(c=>c.method==='GET'||/\/(search|filter|list)$/.test(c.url)),'reports probe GET; only search POSTs');
for(const u of ['/merchant-reports/v1/sales','/merchant-reports/v1/invoices','/reports/v1/summary','/reports/v1/transactions','/merchant-reports/dashboard','/reports/v1/statistics'])
  assert.ok(calls.some(c=>c.url==='https://app.toyou.delivery'+u),u);
assert.ok(r.detail.includes('reports_probe'));
const probeLog=JSON.stringify(JSON.parse(r.detail).attempts.find(a=>a.label==='reports_probe'));
assert.ok(!probeLog.includes('secret-value')); assert.ok(!probeLog.includes('999999')); assert.ok(probeLog.includes('"code"'));
console.log('toyou-portal reports-probe tests ok');

// Reports probe: a 200 sales summary is used as the result; values go to
// the caller, detail carries keys only.
calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push(String(url));
  if(String(url)==='https://app.toyou.delivery/merchant-reports/v1/summary')
    return new Response(JSON.stringify({totalSales:12345.5,totalOrders:77,netAmount:10000}),{status:200,headers:{'content-type':'application/json'}});
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,true); assert.equal(r.salesSummary.totalSales,12345.5); assert.equal(r.salesSummary.totalOrders,77);
assert.ok(r.detail.includes('reports_probe/merchant-reports/v1/summary'));
assert.ok(r.detail.includes('totalSales'));
assert.ok(!r.detail.includes('12345'));
console.log('toyou-portal reports-probe sales tests ok');

// Reports probe: a 200 invoices list is mapped as orders.
calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push(String(url));
  if(String(url)==='https://app.toyou.delivery/reports/v1/invoices')
    return new Response(JSON.stringify({invoices:[{id:'inv1',totalAmount:300,status:'paid'}]}),{status:200,headers:{'content-type':'application/json'}});
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,true); assert.equal(r.orders[0].platform_order_id,'inv1'); assert.equal(r.orders[0].gross,300);
console.log('toyou-portal reports-probe invoices tests ok');

// Dictionary probe: bounded GET batch, distinctive-only logging.
// All-dead responses collapse into counts; batch size caps requests.
calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push({url:String(url),method:opts.method||'GET'});
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,false);
assert.ok(calls.filter(c=>!c.url.includes('/search')&&!c.url.includes('/filter')&&!c.url.includes('/list')).every(c=>c.method==='GET'),'only search/filter/list probes may POST');
const dictLog=JSON.parse(r.detail).attempts.find(a=>a.label==='dictionary_probe');
assert.ok(dictLog,'dictionary_probe logged');
assert.ok(dictLog.tried<=60,'batch bounded at 60, got '+dictLog.tried);
assert.equal(dictLog.distinctive.length,0,'dead statuses not logged individually');
assert.ok(dictLog.counts['403']>=dictLog.tried-1);
assert.ok(dictLog.batches>10,'dictionary spans many rotating batches');
console.log('toyou-portal dictionary-probe bounded tests ok');

// Dictionary probe: a distinctive status (405) is logged with path;
// a 429 stops the batch immediately.
let n=0; calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push(String(url)); n++;
  if(String(url).includes('/merchant/v1/orders')) return new Response(JSON.stringify({error:'Method Not Allowed'}),{status:405,headers:{'content-type':'application/json'}});
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
const dictLog2=JSON.parse(r.detail).attempts.find(a=>a.label==='dictionary_probe');
// 405 path may fall in another rotating batch; if tried, it must be logged.
if(calls.some(u=>u.endsWith('/merchant/v1/orders')))
  assert.ok(dictLog2.distinctive.some(d=>d.p==='/merchant/v1/orders'&&d.s===405));
console.log('toyou-portal dictionary-probe distinctive tests ok');

// Dictionary probe: 429 stops probing (no hammering after rate limit).
let dictCalls=0; const seenUrls=[];
globalThis.fetch=async(url,opts={})=>{const u=String(url); seenUrls.push(u);
  // ladder+reports paths 403; first dictionary-only path 429s
  if(!u.endsWith('/search')&&(u.includes('/merchant/v1/')||u.includes('/portal/v1/')||u.includes('/pos/v1/'))){dictCalls++;return new Response('slow down',{status:429});}
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,false);
const dictLog3=JSON.parse(r.detail).attempts.find(a=>a.label==='dictionary_probe');
if(dictCalls>0) assert.ok(dictLog3.counts['429']>=1);
console.log('toyou-portal dictionary-probe 429 tests ok');

// Dictionary probe: a 200 with orders in the current rotating batch is used.
{
  const { dictCandidates } = await import('../src/connectors/toyou-portal.js');
  const all=dictCandidates(); const batches=Math.ceil(all.length/60);
  const batch=Math.floor(Date.now()/3600000)%batches;
  const target=all[batch*60];
  globalThis.fetch=async(url,opts={})=>{
    if(String(url)==='https://app.toyou.delivery'+target)
      return new Response(JSON.stringify({orders:[{id:'dict1',total:33,status:'delivered'}]}),{status:200,headers:{'content-type':'application/json'}});
    return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
  r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
  assert.equal(r.ok,true,'dictionary 200 orders used via '+target);
  assert.equal(r.orders[0].platform_order_id,'dict1');
  assert.ok(r.detail.includes('dictionary_probe'+target));
  console.log('toyou-portal dictionary-probe success tests ok');
}

// Manual dictionary sweep: 300 paths from batch 0, v1 priority, stops on 429.
{
  const { dictCandidates, dictionaryProbe } = await import('../src/connectors/toyou-portal.js');
  const all = dictCandidates();
  assert.ok(all[0].includes('/v1/'), 'v1 priority first: ' + all[0]);
  let calls = 0; const seenPaths = [];
  globalThis.fetch = async (url) => { calls++; seenPaths.push(String(url));
    return new Response('nf', { status: 404, headers: { 'content-type': 'text/plain' } }); };
  const dp = await dictionaryProbe({}, { batchSize: 300, delayMs: 0, startBatch: 0 });
  assert.equal(dp.batch, 0); assert.equal(dp.tried, 300); assert.equal(calls, 300);
  assert.equal(seenPaths[0], 'https://app.toyou.delivery' + all[0]);
  assert.equal(seenPaths[299], 'https://app.toyou.delivery' + all[299]);
  // 429 stops the sweep immediately.
  calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('slow', { status: calls >= 5 ? 429 : 404 }); };
  const dp2 = await dictionaryProbe({}, { batchSize: 300, delayMs: 0, startBatch: 0 });
  assert.equal(dp2.tried, 5); assert.equal(dp2.counts['429'], 1);
  console.log('toyou-portal dictionary manual-300 tests ok');
}

// Manual sweeps rotate batches: press 1 = batch 0, press 2 = batch 1, disjoint.
{
  const { dictCandidates, _resetManualDictBatchForTests } = await import('../src/connectors/toyou-portal.js');
  _resetManualDictBatchForTests();
  const all = dictCandidates();
  const batches = Math.ceil(all.length / 300);
  assert.ok(batches >= 9 && batches <= 12, 'dictionary ~10 manual batches: ' + batches);
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => { fn(); return 0; };
  try {
    const press = async () => {
      const paths = [];
      globalThis.fetch = async (url) => { paths.push(String(url)); return new Response('nf', { status: 404, headers: { 'content-type': 'text/plain' } }); };
      const rr = await toyouPortal().fetchOrders({ username: 'x' }, { session: { authToken: token }, manual: true });
      const log = JSON.parse(rr.detail).attempts.find(a => a.label === 'dictionary_probe');
      return { log, paths };
    };
    const p1 = await press();
    assert.equal(p1.log.batch, 0); assert.equal(p1.log.tried, 300); assert.equal(p1.log.nextBatch, 1);
    assert.ok(p1.paths.includes('https://app.toyou.delivery' + all[0]));
    assert.ok(p1.paths.includes('https://app.toyou.delivery' + all[299]));
    assert.ok(!p1.paths.includes('https://app.toyou.delivery' + all[300]));
    const p2 = await press();
    assert.equal(p2.log.batch, 1); assert.equal(p2.log.tried, 300); assert.equal(p2.log.nextBatch, 2);
    assert.ok(p2.paths.includes('https://app.toyou.delivery' + all[300]));
    assert.ok(p2.paths.includes('https://app.toyou.delivery' + all[599]));
    assert.ok(!p2.paths.includes('https://app.toyou.delivery' + all[0]));
  } finally { globalThis.setTimeout = realSetTimeout; _resetManualDictBatchForTests(); }
  console.log('toyou-portal dictionary manual rotation tests ok');
}

// POST search probe: filter-only bodies (no items => cannot create),
// argsFields logged on 400, 200 orders used, stops on 429.
{
  const { searchProbe, SEARCH_PATHS } = await import('../src/connectors/toyou-portal.js');
  assert.ok(!SEARCH_PATHS.includes('/delivery/v2/merchant/orders'),'create route excluded');
  const bodies=[];
  globalThis.fetch=async(url,opts={})=>{bodies.push({url:String(url),method:opts.method,body:opts.body?JSON.parse(opts.body):null});
    if(String(url).endsWith('/delivery/v1/merchant/orders/search'))
      return new Response(JSON.stringify({code:'common.validation.field.failed',args:['NotNull','merchantOrderDto','posId']}),{status:400,headers:{'content-type':'application/json'}});
    if(String(url).endsWith('/merchant-reports/v1/orders/search'))
      return new Response(JSON.stringify({content:[{id:'srch1',total:55,status:'delivered'}]}),{status:200,headers:{'content-type':'application/json'}});
    return new Response('nf',{status:404,headers:{'content-type':'text/plain'}});};
  const sp=await searchProbe({Authorization:'Bearer x'});
  assert.ok(bodies.every(b=>b.method==='POST'));
  assert.ok(bodies.every(b=>!('items' in b.body)&&!('products' in b.body)&&!('merchantOrderDto' in b.body)),'filter-only bodies');
  assert.ok(bodies.every(b=>b.body.fromDate&&b.body.toDate&&b.body.page===0));
  const bad=sp.attempts.find(a=>a.p==='/delivery/v1/merchant/orders/search');
  assert.equal(bad.s,400); assert.ok(bad.argsFields.includes('posId'));
  assert.equal(sp.orders[0].platform_order_id,'srch1');
  assert.equal(sp.via,'search_probe/merchant-reports/v1/orders/search');
  // 429 stops probing.
  let n=0; globalThis.fetch=async()=>{n++;return new Response('slow',{status:n>=3?429:404});};
  const sp2=await searchProbe({});
  assert.equal(sp2.attempts.length,3);
  console.log('toyou-portal search-probe tests ok');
}

// GET search probe: three 405-on-POST paths x parameter variants,
// GET only, status+keys logged, 200 orders used, stops on 429.
{
  const { getSearchProbe, GET_SEARCH_PATHS } = await import('../src/connectors/toyou-portal.js');
  assert.deepEqual(GET_SEARCH_PATHS, [
    '/delivery/v1/merchant/orders/search',
    '/delivery/v1/merchant/orders/filter',
    '/delivery/v1/merchant/orders/list',
  ]);
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || 'GET' });
    if (String(url).includes('/orders/list') && String(url).includes('page=0'))
      return new Response(JSON.stringify({ content: [{ id: 'get1', total: 77, status: 'delivered' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ code: 'x', args: ['NotNull', 'fromDate'] }), { status: 400, headers: { 'content-type': 'application/json' } });
  };
  const gp = await getSearchProbe({ Authorization: 'Bearer x' });
  assert.ok(calls.every(c => c.method === 'GET'), 'GET only');
  assert.ok(calls.some(c => c.url.endsWith('/orders/search')), 'bare variant tried');
  assert.ok(calls.some(c => c.url.includes('states=')), 'states variant tried');
  assert.ok(calls.some(c => c.url.includes('from-date-time=')), 'datetime variant tried');
  const bad = gp.attempts.find(a => a.p === '/delivery/v1/merchant/orders/search' && a.v === 'none');
  assert.equal(bad.s, 400); assert.ok(bad.argsFields.includes('fromDate')); assert.ok(bad.k.includes('code'));
  assert.equal(gp.orders[0].platform_order_id, 'get1');
  assert.ok(gp.via.startsWith('get_search_probe/delivery/v1/merchant/orders/list'));
  let n = 0; globalThis.fetch = async () => { n++; return new Response('slow', { status: n >= 2 ? 429 : 404 }); };
  const gp2 = await getSearchProbe({});
  assert.equal(gp2.attempts.length, 2);
  console.log('toyou-portal get-search-probe tests ok');
}
