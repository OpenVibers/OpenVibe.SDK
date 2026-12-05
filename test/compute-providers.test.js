'use strict';
const assert=require('node:assert/strict');
const {createProviders}=require('../src/compute');
(async()=>{
 const calls=[];
 const fetch=async(url,opts)=>{
  calls.push({url,...opts});
  let body={};
  if(url.includes('server_types')) body={server_types:[{name:'cx',memory:4,cores:2,prices:[{location:'fsn1',price_hourly:{gross:'0.01'}}]}]};
  else if(url.endsWith('/servers') && opts.method==='POST') body={server:{id:42}};
  else if(url.includes('/servers/')) body={server:{status:'running'}};
  else if(url.includes('live_data')) body={server:[{Id:1,Prices:{hourly:{EUR:0.06},monthly:{EUR:40},setup:{EUR:0}},Hardware:{RAM:{Size:64}},Details:{Datacenter:{Name:'FSN1'}}}]};
  else if(url.includes('bundles')) body={offers:[{id:2,dph_total:0.2,cpu_ram:32000,gpu_ram:24000,num_gpus:1,geolocation:'US'}]};
  else if(url.includes('/asks/')) body={new_contract:9};
  else if(url.includes('/instances/')) body={instances:{actual_status:'running'}};
  else if(url.includes('graphql')) body={data:{gpuTypes:[{id:'a',displayName:'GPU',memoryInGb:24,securePrice:0.3}]}};
  else if(url.endsWith('/pods') && opts.method==='POST') body={id:'p'};
  else if(url.includes('/pods/')) body={desiredStatus:'RUNNING'};
  else if(url.includes('community/offers')) body={offers:[{id:'c',region:'US'}]};
  else if(url.endsWith('/auth/time')) body=100;
  else if(url.includes('/order/catalog')) body={locale:{currencyCode:'USD'},addons:[{planCode:'b-hour',product:'publiccloud-instance',pricings:[{interval:1,intervalUnit:'hour',type:'consumption',mode:'default',price:2000000}]}]};
  else if(url.endsWith('/flavor')) body=[{id:'b',available:true,ram:4,region:'GRA',planCodes:{hourly:'b-hour'}}];
  else if(url.endsWith('/instance')) body={id:'i'};
  else if(url.includes('/instance/')) body={status:'ACTIVE'};
  return {ok:true,status:200,json:async()=>body};
 };
 const config=Object.fromEntries(['hetzner','vast','runpod','ovh'].map(n=>[n,{key:'stub',application_secret:'stub',consumer_key:'stub',project:'project'}]));
 const ps=createProviders({fetch,config,now:()=>100});
 for(const name of ['hetzner','ovh','vast','runpod']){
  const q=(await ps[name].quote())[0]; assert.ok(q.hourly>0,name); assert.equal(q.expires_at,60100);
  const r=await ps[name].provision(q,{label:'test',image:'prepared'}); assert.ok(r.id);
  assert.ok((await ps[name].health(r.id)).state); await ps[name].release(r.id);
 }
 assert.equal((await ps['hetzner-auction'].quote())[0].provisionable,false);
 assert.equal((await ps.community.quote())[0].hourly,null);
 assert.equal(calls.find(c=>c.url.includes('/asks/')).method,'PUT');
 assert.ok(calls.find(c=>c.url==='https://rest.runpod.io/v1/pods'));
 assert.ok(calls.filter(c=>c.url.includes('/cloud/project/')).every(c=>c.headers['X-Ovh-Signature'].startsWith('$1$')));
 const noKey=createProviders({fetch});
 for(const name of ['hetzner','ovh','vast','runpod']) await assert.rejects(noKey[name].provision({id:'1'},{image:'x'}),/key|credentials/);
 await assert.rejects(ps.community.provision(),/router/);
 await assert.rejects(ps['hetzner-auction'].provision(),/quote only/);
 console.log('compute provider API stubs and key gates: passed');

 // TierHive: live per-resource prices from its public feed; quote-only until its API opens.
 {
  const feed={locations:[{location_id:1,name:'London, UK',country_code:'GB',max_ram_mb:8192},{location_id:14,name:'Tokyo, JP',country_code:'JP',max_ram_mb:1024}],
   cpu_tiers:[{token_cost_per_hour:'0.000000',is_default:0},{token_cost_per_hour:'0.000020',is_default:1}],
   iops_tiers:[{token_cost_per_hour:'0.000000',is_default:0},{token_cost_per_hour:'0.000020',is_default:1}],
   network_tiers:[{token_cost_per_hour:'0.000000',is_default:0},{token_cost_per_hour:'0.000020',is_default:1}],
   base_costs:[{resource_name:'ram',location_id:null,tier_name:null,token_cost_per_unit_hour:'0.00000090',is_active:1},
    {resource_name:'fast_disk',location_id:null,tier_name:null,token_cost_per_unit_hour:'0.00002000',is_active:1},
    {resource_name:'DHCP',location_id:null,tier_name:null,token_cost_per_unit_hour:'0.00000100',is_active:1}]};
  const th=createProviders({fetch:async(url)=>({ok:true,status:200,json:async()=>url.includes('tierhive.com/api/pricing.php')?feed:{}}),now:()=>100}).tierhive;
  const qs=await th.quote();
  const two=qs.find(q=>q.region==='London, UK'&&q.ram_mb===2048);
  assert.equal(two.hourly,0.002344,'2 GB, 25 GB NVMe at the lowest tiers, DHCP included');
  assert.equal(two.default_tiers_hourly,0.002404);
  assert.equal(two.disk_gb,25); assert.equal(two.network,'nat-ipv4'); assert.equal(two.currency,'USD'); assert.equal(two.expires_at,60100);
  assert.ok(!qs.some(q=>q.region==='Tokyo, JP'&&q.ram_mb>1024),'a location\'s RAM limit holds');
  assert.equal(two.provisionable,false); assert.match(two.reason,/API is not open/);
  assert.deepEqual(await th.quote({gpu_mb:24576}),[],'no GPUs');
  await assert.rejects(th.provision(two,{image:'x'}),/not open yet/);
  await assert.rejects(createProviders({fetch:async()=>({ok:true,status:200,json:async()=>({locations:[]})})}).tierhive.quote(),/lacks ram or disk/);
 }
})().catch(e=>{console.error(e);process.exit(1);});
