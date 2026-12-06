'use strict';
const { createHash } = require('node:crypto');
const enc = encodeURIComponent;

/** Provider errors intentionally exclude response bodies (which can contain credentials/user-data). */
async function json(fetch, url, { method = 'GET', headers = {}, body } = {}) {
    const r = await fetch(url, { method, headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}), redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`provider HTTP ${r.status}`);
    return r.status === 204 ? {} : r.json();
}
const positive = (v) => Number.isFinite(Number(v)) && Number(v) > 0;
const quote = (provider, id, region, hourly, currency, ram_mb, extra = {}) => ({ provider, id: String(id), region,
    hourly: positive(hourly) ? Number(hourly) : null, currency, ram_mb: Number(ram_mb) || 0, gpu_mb: 0,
    setup: 0, billing_seconds: 3600, tier: 'partner', ...extra });
function createProviders({ fetch: fetchImpl = globalThis.fetch, config = {}, now = Date.now } = {}) {
    const call = (url, opts) => json(fetchImpl, url, opts);
    const c = (name) => config[name] || {};
    function keyed(name) { if (!c(name).key) throw new Error(`${name}: key required`); }
    const bearer = (name) => c(name).key ? { Authorization: `Bearer ${c(name).key}` } : {};
    const hc = 'https://api.hetzner.cloud/v1';
    const ovh = 'https://eu.api.ovh.com/1.0';
    async function ovhCall(path, method = 'GET', body) {
        const v = c('ovh');
        if (!v.key || !v.application_secret || !v.consumer_key) throw new Error('ovh: application and consumer credentials required');
        const url = ovh + path;
        const timestamp = String(await call(ovh + '/auth/time'));
        const signature = '$1$' + createHash('sha1').update([v.application_secret, v.consumer_key, method, url, body ? JSON.stringify(body) : '', timestamp].join('+')).digest('hex');
        return call(url, { method, body, headers: { 'X-Ovh-Application': v.key, 'X-Ovh-Consumer': v.consumer_key, 'X-Ovh-Timestamp': timestamp, 'X-Ovh-Signature': signature } });
    }
    const providers = {
        hetzner: {
            async quote() {
                // Cloud catalogue requires an API token; no scraped price is substituted.
                keyed('hetzner');
                const r = await call(hc + '/server_types?per_page=50', { headers: bearer('hetzner') });
                return (r.server_types || []).flatMap((s) => (s.prices || []).map((p) => quote('hetzner', s.name, p.location, p.price_hourly.gross, 'EUR', s.memory * 1024,
                    { tier: 'dedicated', cpu: s.cores, source: hc + '/server_types', included_traffic: p.included_traffic, egress_hourly: null })));
            },
            async provision(q, spec) {
                keyed('hetzner');
                if (!spec.image) throw new Error('hetzner: prepared Link image required');
                const r = await call(hc + '/servers', { method: 'POST', headers: bearer('hetzner'), body: { name: spec.label, server_type: q.id, location: q.region,
                    image: spec.image, start_after_create: true, public_net: { enable_ipv4: false, enable_ipv6: true }, labels: { 'openvibe-broker': spec.label } } });
                return { id: String(r.server.id) };
            },
            async health(id) { const r = await call(hc + '/servers/' + enc(id), { headers: bearer('hetzner') }); return r ? { state: r.server.status, deleted: false } : { deleted: true }; },
            async release(id) { keyed('hetzner'); await call(hc + '/servers/' + enc(id), { method: 'DELETE', headers: bearer('hetzner') }); },
        },
        'hetzner-auction': {
            async quote() {
                const url = 'https://www.hetzner.com/_resources/app/data/app/live_data_sb.json';
                const r = await call(url);
                return (r.server || []).map((s) => quote('hetzner-auction', s.Id, s.Details?.Datacenter?.Name, s.Prices?.hourly?.EUR, 'EUR', (s.Hardware?.RAM?.Size || 0) * 1024,
                    { tier: 'dedicated', monthly: s.Prices?.monthly?.EUR, setup: s.Prices?.setup?.EUR ?? null, source: url, provisionable: false, reason: 'dedicated purchase requires reviewed cancellation and setup terms' }));
            },
            async provision() { throw new Error('auction: quote only; dedicated purchase and cancellation terms require review'); },
            async health() { return { state: 'quote-only' }; },
            async release() { throw new Error('auction: no broker-owned purchase'); },
        },
        ovh: {
            async quote() {
                const url = ovh + '/order/catalog/public/cloud?ovhSubsidiary=IE';
                const catalog = await call(url);
                const plans = (catalog.addons || []).filter(p => p.product === 'publiccloud-instance');
                const priced = (p) => p.pricings?.find(v => v.interval === 1 && v.intervalUnit === 'hour' && v.mode === 'default' && v.type === 'consumption');
                const cost = (v) => (v.price + (v.tax || 0)) / 1e8;
                // Public prices can be compared without credentials; a project flavor is needed to rent.
                if (!c('ovh').project || !c('ovh').key) return plans.flatMap(p => {
                    const v = priced(p); if (!v) return [];
                    return [quote('ovh', p.planCode, 'catalogue', cost(v), catalog.locale.currencyCode, (p.blobs?.technical?.memory?.size || 0) * 1024,
                        { tier: 'dedicated', source: url, provisionable: false, reason: 'project credentials required to resolve region and availability' })];
                });
                const flavors = await ovhCall('/cloud/project/' + enc(c('ovh').project) + '/flavor');
                return flavors.flatMap((f) => {
                    const plan = plans.find(p => p.planCode === f.planCodes?.hourly);
                    const price = plan && priced(plan);
                    if (!price || !f.available) return [];
                    return [quote('ovh', f.id, f.region, cost(price), catalog.locale.currencyCode, f.ram * 1024,
                        { tier: 'dedicated', cpu: f.vcpus, source: url, billing_seconds: 3600 })];
                });
            },
            async provision(q, spec) {
                keyed('ovh'); if (!spec.image) throw new Error('ovh: prepared Link image required');
                const r = await ovhCall('/cloud/project/' + enc(c('ovh').project) + '/instance', 'POST', { name: spec.label, flavorId: q.id, region: q.region, imageId: spec.image, monthlyBilling: false });
                return { id: r.id };
            },
            async health(id) { const r = await ovhCall('/cloud/project/' + enc(c('ovh').project) + '/instance/' + enc(id)); return r ? { state: r.status, deleted: false } : { deleted: true }; },
            async release(id) { await ovhCall('/cloud/project/' + enc(c('ovh').project) + '/instance/' + enc(id), 'DELETE'); },
        },
        vast: {
            async quote(req = {}) {
                const url = 'https://console.vast.ai/api/v0/bundles/';
                const r = await call(url, { method: 'POST', headers: bearer('vast'), body: { type: 'ondemand', rentable: { eq: true }, verified: { eq: true }, gpu_ram: { gte: req.gpu_mb || 1 }, limit: 100 } });
                return (r.offers || []).map((s) => quote('vast', s.id, s.geolocation, s.dph_total, 'USD', s.cpu_ram,
                    { gpu_mb: s.gpu_ram * s.num_gpus, gpu: s.gpu_name, billing_seconds: 1, source: url, tier: 'partner', disk_hourly: s.storage_cost, egress_hourly: null }));
            },
            async provision(q, spec) {
                keyed('vast'); if (!spec.image) throw new Error('vast: image required');
                const r = await call('https://console.vast.ai/api/v0/asks/' + enc(q.id) + '/', { method: 'PUT', headers: bearer('vast'), body: { image: spec.image, label: spec.label, disk: spec.disk_gb || 20, runtype: 'args', args: spec.command || '' } });
                if (!r?.new_contract) throw new Error('vast: create outcome unknown');
                return { id: String(r.new_contract) };
            },
            async health(id) { const r = await call('https://console.vast.ai/api/v0/instances/' + enc(id) + '/', { headers: bearer('vast') }); return r ? { state: (r.instances || r).actual_status, deleted: false } : { deleted: true }; },
            async release(id) { keyed('vast'); await call('https://console.vast.ai/api/v0/instances/' + enc(id) + '/', { method: 'DELETE', headers: bearer('vast') }); },
        },
        runpod: {
            async quote() {
                const url = 'https://api.runpod.io/graphql';
                const r = await call(url, { method: 'POST', body: { query: '{ gpuTypes { id displayName memoryInGb securePrice communityPrice } }' } });
                if (r.errors) throw new Error('runpod: price catalogue unavailable');
                return (r.data?.gpuTypes || []).map((s) => quote('runpod', s.id, 'any', s.securePrice, 'USD', 0,
                    { gpu_mb: s.memoryInGb * 1024, gpu: s.displayName, billing_seconds: 1, source: url, egress_hourly: null }));
            },
            async provision(q, spec) {
                keyed('runpod'); if (!spec.image) throw new Error('runpod: image required');
                const r = await call('https://rest.runpod.io/v1/pods', { method: 'POST', headers: bearer('runpod'), body: { name: spec.label, imageName: spec.image, gpuTypeIds: [q.id], gpuCount: 1,
                    cloudType: 'SECURE', containerDiskInGb: spec.disk_gb || 20, volumeInGb: 0, ...(spec.command ? { dockerStartCmd: spec.command } : {}) } });
                if (!r?.id) throw new Error('runpod: create outcome unknown');
                return { id: r.id };
            },
            async health(id) { const r = await call('https://rest.runpod.io/v1/pods/' + enc(id), { headers: bearer('runpod') }); return r ? { state: r.desiredStatus, deleted: false } : { deleted: true }; },
            async release(id) { keyed('runpod'); await call('https://rest.runpod.io/v1/pods/' + enc(id), { method: 'DELETE', headers: bearer('runpod') }); },
        },
        // GPU.ai (gpu.ai, 2026-12-05): on-demand GPUs from many clouds, per-second billing. Its catalogue is public
        // (GET /v1/pricing, /v1/gpu-types, no key); a row's price_per_hour covers the whole offering (gpu_count GPUs).
        // Creating answers with an operation, not a machine: until the operation names its instance, the remote id is
        // the operation's ("op:<id>"), and health and release resolve it. Runtime caps become auto_terminate_hours so a
        // forgotten machine stops billing by itself.
        gpuai: (() => {
            const api = 'https://api.gpu.ai/v1';
            const opRef = (id) => String(id).startsWith('op:') ? String(id).slice(3) : null;
            async function instanceOf(id) {
                const op = opRef(id);
                if (!op) return { instance: String(id) };
                const r = await call(api + '/operations/' + enc(op), { headers: bearer('gpuai') });
                if (!r) return { gone: true };
                if (r.resource_id) return { instance: String(r.resource_id) };
                return { op, state: r.state };
            }
            return {
                async quote(req = {}) {
                    const types = await call(api + '/gpu-types');
                    const vram = new Map(((types && types.data) || types || []).map((t) => [t.gpu_type, Number(t.vram_gb) || 0]));
                    const rows = [];
                    let cursor = '';
                    for (let page = 0; page < 5; page++) {
                        const r = await call(api + '/pricing?tier=on_demand&limit=200' + (cursor ? '&cursor=' + enc(cursor) : ''));
                        rows.push(...((r && r.data) || []));
                        cursor = r && r.next_cursor;
                        if (!cursor) break;
                    }
                    return rows.filter((s) => s.offering_id && Number(s.available) > 0)
                        .map((s) => quote('gpuai', s.offering_id, s.region, s.price_per_hour, 'USD', (Number(s.ram_gb) || 0) * 1024, {
                            gpu_mb: (vram.get(s.gpu_type) || 0) * 1024 * (Number(s.gpu_count) || 1), gpu: s.gpu_type,
                            gpu_type: s.gpu_type, gpu_count: Number(s.gpu_count) || 1, cpu: s.cpu_cores,
                            capacity: s.capacity_class || (s.community ? 'community' : 'secure'), deployment: s.deployment_type,
                            billing_seconds: 1, disk_hourly: s.disk_price_per_gb_hour, source: api + '/pricing', egress_hourly: null }))
                        .filter((q) => !req.gpu_mb || q.gpu_mb >= req.gpu_mb);
                },
                async provision(q, spec) {
                    keyed('gpuai'); if (!spec.image) throw new Error('gpuai: image required');
                    if (!q.gpu_type) throw new Error('gpuai: quote without a gpu type');
                    const hours = spec.runtime_ms ? Math.min(720, Math.max(1, Math.ceil(spec.runtime_ms / 3600000))) : null;
                    const r = await call(api + '/instances', { method: 'POST', headers: { ...bearer('gpuai'), 'Idempotency-Key': 'ov-' + spec.label },
                        body: { gpu_type: q.gpu_type, gpu_count: q.gpu_count || 1, tier: 'on_demand', offering_id: q.id, name: spec.label,
                            image: spec.image, max_price_per_hour: q.hourly, viewed_price_per_hour: q.hourly,
                            ...(spec.disk_gb ? { disk_gb: spec.disk_gb } : {}), ...(spec.command ? { cmd: ['sh', '-c', spec.command] } : {}),
                            ...(hours ? { auto_terminate_hours: hours } : {}) } });
                    if (r?.resource_id) return { id: String(r.resource_id) };
                    if (!r?.operation_id) throw new Error('gpuai: create outcome unknown');
                    return { id: 'op:' + r.operation_id };
                },
                async health(id) {
                    const w = await instanceOf(id);
                    if (w.gone) return { deleted: true };
                    if (w.op) return ['failed', 'cancelled'].includes(w.state) ? { state: 'error', deleted: true } : { state: 'allocating', deleted: false };
                    const r = await call(api + '/instances/' + enc(w.instance), { headers: bearer('gpuai') });
                    return r && r.status !== 'terminated' ? { state: r.status, deleted: false } : { deleted: true };
                },
                async release(id) {
                    keyed('gpuai');
                    const w = await instanceOf(id);
                    if (w.gone) return;
                    if (w.op) { await call(api + '/operations/' + enc(w.op) + '/cancel', { method: 'POST', headers: bearer('gpuai') }); return; }
                    await call(api + '/instances/' + enc(w.instance), { method: 'DELETE', headers: bearer('gpuai') });
                },
            };
        })(),
        // TierHive (tierhive.com, KernelKeepers LTD): hourly NAT VPS in 20 locations, priced per resource-hour from its
        // public feed (/api/pricing.php: RAM per MB-hour, fast disk per GB-hour, DHCP, CPU/IOPS/network tiers; 1 token =
        // $1). A quote is one of the standard shapes per location, within that location's RAM limit, at the feed's
        // default tiers. Its public API is not open yet (2026-12-05: "coming soon"), so a quote is not provisionable:
        // TierHive machines made in its panel join as Link nodes with their hourly price in the inventory instead.
        tierhive: {
            async quote(req = {}) {
                if (req.gpu_mb) return [];
                const url = 'https://tierhive.com/api/pricing.php';
                const r = await call(url);
                if (!r || !Array.isArray(r.locations)) throw new Error('tierhive: price feed unavailable');
                const rate = Object.fromEntries((r.base_costs || []).filter((b) => b.is_active !== 0 && b.location_id == null && b.tier_name == null)
                    .map((b) => [b.resource_name, Number(b.token_cost_per_unit_hour)]));
                if (!(rate.ram > 0) || !(rate.fast_disk > 0)) throw new Error('tierhive: price feed lacks ram or disk rates');
                // The plan cards price the lowest CPU, IOPS and network tiers; the calculator's defaults cost a little more.
                const cheapest = (list) => Math.min(...(list || []).map((t) => Number(t.token_cost_per_hour) || 0), Infinity);
                const byDefault = (list) => { const d = (list || []).find((t) => Number(t.is_default) === 1); return d ? Number(d.token_cost_per_hour) || 0 : 0; };
                const low = (v) => (Number.isFinite(v) ? v : 0);
                const extras = low(cheapest(r.cpu_tiers)) + low(cheapest(r.iops_tiers)) + low(cheapest(r.network_tiers)) + (rate.DHCP || 0);
                const defaults = byDefault(r.cpu_tiers) + byDefault(r.iops_tiers) + byDefault(r.network_tiers) + (rate.DHCP || 0);
                const shapes = [[128, 1], [512, 5], [1024, 10], [2048, 25], [4096, 50], [8192, 50]];
                const hourlyOf = (ram, disk, add = extras) => Math.round((ram * rate.ram + disk * rate.fast_disk + add) * 1e6) / 1e6;
                return r.locations.flatMap((l) => shapes.filter(([ram]) => ram <= (Number(l.max_ram_mb) || 0)).map(([ram, disk]) =>
                    quote('tierhive', `${l.location_id}:${ram}`, l.name, hourlyOf(ram, disk), 'USD', ram, {
                        tier: 'partner', disk_gb: disk, cpu_kind: 'shared', network: 'nat-ipv4', country: l.country_code || null,
                        performance: 'lowest tiers', default_tiers_hourly: hourlyOf(ram, disk, defaults),
                        billing_seconds: 3600, source: url, egress_hourly: 0,
                        provisionable: c('tierhive').key && c('tierhive').api_open === true ? true : false,
                        reason: c('tierhive').api_open === true ? undefined : 'TierHive\'s public API is not open yet: make the VPS in its panel and enroll it as a Link node',
                    })));
            },
            async provision() { throw new Error('tierhive: public API not open yet; enroll a panel-made VPS as a Link node'); },
            async health() { return { state: 'panel-managed' }; },
            async release() { throw new Error('tierhive: release it in the TierHive panel (public API not open yet)'); },
        },
        community: {
            async quote() {
                const url = 'https://ai.openvibe.services/api/v1/community/offers';
                const r = await call(url);
                if (!r) throw new Error('community: offers endpoint unavailable');
                return (r.offers || []).map((s) => quote('community', s.id || s.offer_id, s.region || 'unknown', s.price_per_hour, 'USD', s.ram_mb,
                    { tier: 'community', gpu_mb: s.gpu_ram_mb || 0, source: url, provisionable: false, reason: 'inference offers are token-priced; not a machine rental' }));
            },
            async provision() { throw new Error('community: use the existing AI offer router or Bot desk lease'); },
            async health() { return { state: 'offer' }; },
            async release() { throw new Error('community: no broker-owned machine'); },
        },
    };
    // Quotes have short leases. Provisioners must re-quote before taking a reservation.
    for (const [name, p] of Object.entries(providers)) {
        const read = p.quote;
        p.quote = async (...args) => (await read(...args)).map((q) => ({ ...q, quoted_at: now(), expires_at: now() + 60000 }));
        p.id = name;
        p.configured = Boolean(c(name).key);
    }
    return providers;
}
module.exports = { createProviders };
