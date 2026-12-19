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
assert.ok(calls.every(c=>c.method==='GET'),'pull ladder must be read-only GET');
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
assert.ok(posts.length>=1 && posts.every(x=>x.url==='https://app.toyou.delivery/catalog/v1/merchantuser/authtoken'));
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
assert.ok(calls.every(c=>c.method==='GET'),'reports probe must be GET only');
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
