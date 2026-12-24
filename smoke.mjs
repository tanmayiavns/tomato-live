import http from 'node:http';
const B='http://127.0.0.1:3400', J={'content-type':'application/json'};
const call=async(m,u,t,b)=>{const r=await fetch(B+u,{method:m,headers:{...J,...(t?{authorization:'Bearer '+t}:{})},body:b?JSON.stringify(b):undefined});return {s:r.status,j:await r.json().catch(()=>null)}};
const a=(await call('POST','/api/eval/actors',null,{riders:1,restaurants:1,customers:1,near:{lat:-12.5,lng:131.2}})).j;
const c=new (await import('pg')).default.Client({connectionString:process.env.DATABASE_URL});await c.connect();
const {rows:[rp]}=await c.query('select lat,lng from restaurants where user_id=$1',[a.restaurants[0].id]);
await call('POST',`/api/riders/${a.riders[0].id}/location`,a.riders[0].token,{lat:rp.lat+0.01,lng:rp.lng});
const o=(await call('POST','/api/orders',a.customers[0].token,{restaurant_id:a.restaurants[0].id,items:[{name:'x',price:100,quantity:1}]})).j;
console.log('order created without a delivery address:',o.status,o.delivery);
const ctrl=new AbortController();
const res=await fetch(`${B}/api/orders/${o.id}/track?token=${a.customers[0].token}`,{signal:ctrl.signal});
console.log('track ->',res.status,res.headers.get('content-type'));
const reader=res.body.getReader();const dec=new TextDecoder();let buf='';
const t=Date.now();
while(Date.now()-t<2500){const {value,done}=await Promise.race([reader.read(),new Promise(r=>setTimeout(()=>r({done:true}),2500))]);if(done)break;buf+=dec.decode(value);if(buf.includes('snapshot'))break;}
console.log(buf.trim().split('\n\n').map(x=>x.slice(0,150)).join('\n'));
ctrl.abort();await c.end();process.exit(0);
