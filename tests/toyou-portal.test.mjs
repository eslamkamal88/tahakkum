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
assert.equal(calls.at(-1).url,'https://app.toyou.delivery/publicorders/v1/orders');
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

// Live 2026-12-19: v2 GET=405 -> POST search bodies; merchant-reports
// GET=501 (prefix stripped) -> sub-paths + POST. Success via v2 POST page.
calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push({url:String(url),method:opts.method||'GET',body:opts.body});
  if(String(url)==='https://app.toyou.delivery/delivery/v2/merchant/orders'&&(opts.method==='POST')&&JSON.parse(opts.body).size===20&&!JSON.parse(opts.body).fromDate)
    return new Response(JSON.stringify({data:{content:[{id:'v2p1',total:55,status:'delivered'}]}}),{status:200,headers:{'content-type':'application/json'}});
  return new Response(JSON.stringify({message:'Method Not Allowed'}),{status:405,headers:{'content-type':'application/json'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,true); assert.equal(r.orders[0].platform_order_id,'v2p1');
assert.ok(calls.some(c=>c.method==='POST'&&c.url.endsWith('/delivery/v2/merchant/orders')&&c.body==='{}'));
console.log('toyou-portal v2-post tests ok');

// merchant-reports sub-paths are all attempted when everything fails
calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push({url:String(url),method:opts.method||'GET'});
  if(String(url).includes('/merchant-reports/')) return new Response(JSON.stringify({message:'No static resource'}),{status:501,headers:{'content-type':'application/json'}});
  if(String(url).includes('/publicorders/')) return new Response('{}',{status:404,headers:{'content-type':'application/json'}});
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,false); assert.equal(r.reason,'orders_http_403');
for(const u of ['/merchant-reports/v1/merchant/orders','/merchant-reports/orders','/merchant-reports/v1/reports/orders'])
  assert.ok(calls.some(c=>c.url==='https://app.toyou.delivery'+u&&c.method==='GET'),u);
assert.ok(calls.some(c=>c.url==='https://app.toyou.delivery/merchant-reports/v1/orders'&&c.method==='POST'));
assert.ok(r.detail.includes('merchant_reports_merchant_orders_browser'));
console.log('toyou-portal merchant-reports subpath tests ok');

// Live 2026-12-19: v2 POST -> 400 common.validation.field.failed [code,args].
// args field names are logged; arg values/secrets never are. Candidate
// bodies carry merchantId + items:[] (cannot create an order).
calls=[]; globalThis.fetch=async(url,opts={})=>{calls.push({url:String(url),method:opts.method||'GET',body:opts.body});
  if(String(url)==='https://app.toyou.delivery/delivery/v2/merchant/orders'&&opts.method==='POST')
    return new Response(JSON.stringify({code:'common.validation.field.failed',args:[{field:'posId',rejectedValue:'SECRET-MERCHANT-ID-123456789'},'items','customer.phone']}),{status:400,headers:{'content-type':'application/json'}});
  if(String(url).includes('/publicorders/')) return new Response('{}',{status:404,headers:{'content-type':'application/json'}});
  return new Response('Forbidden',{status:403,headers:{'content-type':'text/plain'}});};
r=await toyouPortal().fetchOrders({username:'x'},{session:{authToken:token}});
assert.equal(r.ok,false); assert.equal(r.reason,'orders_http_403');
assert.ok(r.detail.includes('"argsFields":["posId","items","customer.phone"]'),r.detail);
assert.ok(!r.detail.includes('SECRET-MERCHANT-ID')); assert.ok(!r.detail.includes('123456789'));
const cand=calls.filter(c=>c.method==='POST'&&c.url.endsWith('/delivery/v2/merchant/orders')).map(c=>JSON.parse(c.body));
assert.ok(cand.some(b=>b.merchantId==='SECRET-MERCHANT-ID-123456789'&&Array.isArray(b.items)&&b.items.length===0));
assert.ok(cand.some(b=>b.branchId&&b.posId&&Array.isArray(b.items)&&b.items.length===0));
assert.ok(cand.every(b=>!b.items||b.items.length===0)); // never a creatable order
console.log('toyou-portal v2-args-diagnostic tests ok');
