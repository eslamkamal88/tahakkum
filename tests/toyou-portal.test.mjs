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
