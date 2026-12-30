
'use strict';

const SUPABASE_URL = 'https://vvvdtezgqscfbnljcdue.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_qyfMjuz-tav5i63Qpp1OeQ_hxCvvR0r';
const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

let remoteReady = false, syncTimer = null, syncing = false, syncAgain = false;
const K = 'mfpm.v1', TYPES = ['Lumpsum', 'SIP', 'SWP', 'Redemption', 'Switch-In', 'Switch-Out'], OUT = ['SWP', 'Redemption', 'Switch-Out'];
const ALL_TABS = [['dash', 'Dashboard'], ['hold', 'Holdings'], ['tx', 'Transactions'], ['sip', 'SIP / SWP'], ['nav', 'NAV'], ['fund', 'Funds'], ['dist', 'Distributors'], ['imp', 'Import']];
const HEADER_TABS = ALL_TABS.filter(([k]) => ['dash', 'hold', 'tx'].includes(k));
const DRAWER_TABS = ALL_TABS.filter(([k]) => !['dash', 'hold', 'tx'].includes(k));
const TABS = ALL_TABS; // keep for compatibility
let S = JSON.parse(localStorage.getItem(K) || 'null') || { funds: [], txns: [], sips: [], navs: {}, ran: {} }, tab = 'dash', pend = [], seq = 0, autoSeq = 0;

const $ = s => document.querySelector(s), m = (a, f) => a.map(f).join('');
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function save() {
    localStorage.setItem(K, JSON.stringify(S));
    if (remoteReady) queueRemoteSync();
}

const inr = n => (n < 0 ? '-' : '') + '₹' + Math.abs(n).toLocaleString('en-IN', { maximumFractionDigits: 0 });
const n4 = n => (+n).toLocaleString('en-IN', { maximumFractionDigits: 4 });
const pc = n => n == null ? '—' : (n * 100).toFixed(2) + '%';
const cl = n => n > 0 ? 'pos' : n < 0 ? 'neg' : '';
const sum = (a, k) => a.reduce((s, x) => s + x[k], 0);
const iso = d => d.toISOString().slice(0, 10);
const fs = v => String(v ?? '').replace(/\.0$/, '').trim();
const isSkipped = t => t.status === 'Skipped';
const PF = () => $('#pf').value;
const DIST = () => $('#dist') ? $('#dist').value : '';
const today = () => iso(new Date(Date.now() - new Date().getTimezoneOffset() * 6e4));

const tbl = (h, r) => `<div class="tw"><table><thead><tr>${m(h, x => `<th>${x}</th>`)}</tr></thead><tbody>${m(r, x => `<tr>${m(x, c => `<td>${c}</td>`)}</tr>`)}</tbody></table></div>`;
const span = (v, t) => `<span class="${cl(v)}">${t}</span>`;

function toast(t) {
    const e = $('#toast');
    e.textContent = t;
    e.className = 'show';
    setTimeout(() => e.className = '', 3500);
}

function toISO(v) {
    // Handles Date, Excel serial, YYYY-MM-DD and DD-MM-YYYY.
    if (v instanceof Date) return iso(new Date(v.getTime() + 432e5));
    if (typeof v === 'number') return iso(new Date(Math.round((v - 25569) * 864e5) + 432e5));

    const s = String(v || '').trim();
    let x;

    if (x = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))
        return `${x[1]}-${x[2].padStart(2, '0')}-${x[3].padStart(2, '0')}`;

    if (x = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})/))
        return `${x[3]}-${x[2].padStart(2, '0')}-${x[1].padStart(2, '0')}`;

    return null;
}

function formatDate(v) {
    const date = toISO(v);
    return date ? date.split('-').reverse().join('-') : String(v ?? '—');
}

/* ---------- NAV (mfapi.in) ---------- */

const hist = {};

async function history(c) {
    if (!hist[c]) {
        const r = await fetch('https://api.mfapi.in/mf/' + c);
        if (!r.ok) throw Error(r.status);

        hist[c] = ((await r.json()).data || []).map(x => ({
            d: toISO(x.date),
            n: parseFloat(x.nav)
        }));
    }

    return hist[c];
}

async function schemeNameFromInput(value) {
    const input = String(value || '').trim();
    if (!/^\d+$/.test(input)) return input;
    if (!Number.isSafeInteger(Number(input)) || Number(input) <= 0) {
        throw Error('Enter a valid AMFI number');
    }

    const response = await fetch('https://api.mfapi.in/mf/' + input);
    if (!response.ok) throw Error(`AMFI lookup failed (${response.status})`);

    const result = await response.json();
    const name = result.meta && String(result.meta.scheme_name || '').trim();
    if (!name) throw Error(`No scheme found for AMFI number ${input}`);
    return name;
}

async function navOn(c, date) {
    const e = (await history(c)).find(x => x.d <= date);
    return e ? e.n : null;
}

async function refreshNav() {
    const codes = [...new Set(S.funds.map(f => f.code))];
    let ok = 0;

    await Promise.all(codes.map(async c => {
        try {
            const h = await history(c);
            if (h.length) {
                S.navs[c] = {
                    latest: h[0].n,
                    prev: (h[1] || h[0]).n,
                    date: h[0].d
                };
                ok++;
            }
        } catch (e) {
            console.warn(c, e);
        }
    }));

    S.navAt = today();
    save();
    toast(`NAV updated for ${ok}/${codes.length} schemes`);
    render();
}

/* ---------- DAILY TRANSACTION NAV VERIFICATION ---------- */

async function verifyTxNavs() {
    // Run only once per calendar day
    if (S.navCheckedAt === today()) return;

    const codes = [...new Set(S.txns.map(t => t.code))];
    let fixed = 0, mismatched = 0;

    // Initialise the mismatch store
    S.navMismatch = S.navMismatch || {};

    await Promise.all(codes.map(async code => {
        try {
            // history() caches results so this is cheap after refreshNav()
            const h = await history(code);
            if (!h.length) return;

            S.txns
                .filter(t => t.code === code && !isSkipped(t))
                .forEach(t => {
                    const entry = h.find(x => x.d <= t.date);
                    if (!entry) return;

                    const correct = entry.n;
                    const stored  = t.nav;
                    // Consider it a mismatch if deviation > 0.01%
                    const pctDiff = stored ? Math.abs(correct - stored) / stored : 1;

                    if (pctDiff > 0.0001) {
                        // Record mismatch for UI badge (stored NAV → correct NAV)
                        S.navMismatch[t.id] = { stored, correct };
                        mismatched++;

                        // Auto-correct NAV and recalculate units
                        const out = OUT.includes(t.type);
                        t.nav   = correct;
                        t.units = +((Math.abs(t.amount) / correct) * (out ? -1 : 1)).toFixed(4);
                        fixed++;
                    } else {
                        // Previously flagged but now OK — clear badge
                        delete S.navMismatch[t.id];
                    }
                });
        } catch (err) {
            console.warn('NAV verify error for', code, err);
        }
    }));

    S.navCheckedAt = today();
    if (fixed) {
        save();
        toast(`NAV check: corrected ${fixed} transaction(s) with stale NAV`);
        render();
    } else {
        save();
        console.info('NAV check: all transaction NAVs are accurate');
    }
}

/* ---------- MATHS ---------- */

const pfOf = (fo, c) =>
    (S.funds.find(f => f.folio === fo && f.code === c) ||
        S.funds.find(f => f.folio === fo) || {}).portfolio || '—';

const fundNameOf = (fo, c, fallback = '') =>
    (S.funds.find(f => f.folio === fo && f.code === c) || {}).name || fallback || '';

function xirr(keys, val) {
    const cf = S.txns
        .filter(t => !isSkipped(t) && keys.has(t.folio + '|' + t.code) && t.amount)
        .map(t => [new Date(t.date), -t.amount]);

    cf.push([new Date(), val]);

    const t0 = Math.min(...cf.map(c => c[0]));
    const f = r => cf.reduce(
        (s, [d, a]) => s + a / Math.pow(1 + r, (d - t0) / 31536e6),
        0
    );

    let lo = -.99, hi = 10;
    if (!(f(lo) * f(hi) < 0)) return null;

    for (let i = 0; i < 80; i++) {
        const q = (lo + hi) / 2;
        f(lo) * f(q) <= 0 ? hi = q : lo = q;
    }

    return (lo + hi) / 2;
}

function hold() {
    const mp = {};

    S.funds.forEach(f => {
        mp[f.folio + '|' + f.code] = { ...f, units: 0, inv: 0 };
    });

    const txns = [...S.txns].sort(
        (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)
    );

    txns.forEach(t => {
        if (isSkipped(t)) return;

        const h = mp[t.folio + '|' + t.code] ||
            (mp[t.folio + '|' + t.code] = {
                folio: t.folio,
                code: t.code,
                name: t.name,
                portfolio: pfOf(t.folio, t.code),
                units: 0,
                inv: 0
            });

        if (t.units > 0) {
            h.inv += t.amount;
            h.units += t.units;
        } else if (t.units < 0) {
            h.inv += t.units * (h.units > 0 ? h.inv / h.units : 0);
            h.units += t.units;
        }
    });

    return Object.values(mp)
        .filter(h =>
            (!PF() || h.portfolio === PF()) &&
            (!DIST() || h.distributor === DIST()) &&
            (h.units > 1e-4 || Math.abs(h.inv) > 1)
        )
        .map(h => {
            const n = S.navs[h.code] || {};

            h.nav = n.latest || 0;
            h.prev = n.prev || h.nav;
            h.val = h.units * h.nav;
            h.d1 = h.units * (h.nav - h.prev);
            h.gain = h.val - h.inv;
            h.ret = h.inv > 0 ? h.gain / h.inv : 0;
            h.xirr = xirr(new Set([h.folio + '|' + h.code]), h.val);

            return h;
        });
}

function agg(r) {
    const inv = sum(r, 'inv');
    const val = sum(r, 'val');
    const d1 = sum(r, 'd1');

    return {
        inv,
        val,
        d1,
        d1p: val - d1 ? d1 / (val - d1) : 0,
        gain: val - inv,
        ret: inv > 0 ? (val - inv) / inv : 0,
        xirr: xirr(new Set(r.map(h => h.folio + '|' + h.code)), val)
    };
}

/* ---------- TRANSACTIONS ---------- */

function nextId(prefix = 'TXN') {
    if (prefix === 'AUTO') {
        if (!autoSeq) {
            autoSeq = Math.max(
                0,
                ...S.txns.map(t => +(t.id.match(/^AUTO(\d{1,5})$/) || [0, 0])[1])
            );
        }
        return 'AUTO' + String(++autoSeq).padStart(2, '0');
    }

    if (!seq) {
        seq = Math.max(
            0,
            ...S.txns.map(t => +(t.id.match(/^TXN(\d{1,5})$/) || [0, 0])[1])
        );
    }

    return 'TXN' + String(++seq).padStart(3, '0');
}

function mk(o) {
    const out = OUT.includes(o.type);
    const a = Math.abs(o.amount) * (out ? -1 : 1);
    const f = S.funds.find(f => f.code == o.code && f.folio == o.folio) || {};

    return {
        id: o.id || nextId(),
        date: o.date,
        code: +o.code,
        name: f.name || o.name || '',
        amc: f.amc || '',
        type: o.type,
        amount: a,
        nav: o.nav,
        units: +(o.units
            ? Math.abs(o.units) * (out ? -1 : 1)
            : a / o.nav
        ).toFixed(4),
        folio: o.folio,
        status: o.status || 'Completed'
    };
}

function availableUnits(folio, code) {
    const units = S.txns.reduce((total, t) =>
        !isSkipped(t) &&
        String(t.folio) === String(folio) && String(t.code) === String(code)
            ? total + Math.round(Number(t.units || 0) * 1e4)
            : total,
        0
    );
    return Math.max(0, units) / 1e4;
}

function txEntryChanged() {
    const type = $('#ft');
    const mode = $('#fmode');
    const amount = $('#fa');
    const units = $('#fu');
    const fund = S.funds[+$('#ff').value];
    if (!type || !mode || !amount || !units || !fund) return;

    const isRedemption = type.value === 'Redemption';
    const enterUnits = isRedemption && mode.value === 'units';
    const available = availableUnits(fund.folio, fund.code);

    mode.hidden = !isRedemption;
    amount.hidden = enterUnits;
    amount.required = !enterUnits;
    units.hidden = !enterUnits;
    units.required = enterUnits;
    units.max = String(available);
    $('#favailable').hidden = !enterUnits;
    $('#favailable').textContent = `Available: ${n4(available)} units`;
}

async function addTx(e) {
    e.preventDefault();

    const f = S.funds[+$('#ff').value];
    const date = $('#fd').value;
    const type = $('#ft').value;
    const enterUnits = type === 'Redemption' && $('#fmode').value === 'units';
    const enteredValue = enterUnits ? $('#fu').value : $('#fa').value;
    const value = Number(enteredValue);
    if (!Number.isFinite(value) || value <= 0) {
        return toast(enterUnits ? 'Enter valid units' : 'Enter a valid amount');
    }

    let nav = +$('#fn').value;

    if (!Number.isFinite(nav) || nav <= 0) {
        try {
            nav = await navOn(f.code, date);
        } catch { }
    }

    if (!Number.isFinite(nav) || nav <= 0) return toast('NAV not found — enter it manually');

    const units = enterUnits ? value : value / nav;
    if (type === 'Redemption') {
        const available = availableUnits(f.folio, f.code);
        if (Math.round(units * 1e4) > Math.round(available * 1e4)) {
            return toast(`Redemption exceeds available units (${n4(available)})`);
        }
    }

    S.txns.push(mk({
        date,
        code: f.code,
        folio: f.folio,
        type,
        amount: enterUnits ? value * nav : value,
        units: type === 'Redemption' ? units : undefined,
        nav
    }));

    save();
    render();
    toast('Transaction added');
}

function delTx(id) {
    if (confirm('Delete ' + id + '?')) {
        S.txns = S.txns.filter(t => t.id !== id);
        save();

        if (remoteReady) {
            sb.from('mf_transactions')
                .delete()
                .eq('transaction_id', id)
                .then(({ error }) => {
                    if (error) console.error('Supabase delete transaction:', error.message);
                });
        }

        render();
    }
}

let editTxId = null;

function editTx(id) {
    editTxId = (editTxId === id) ? null : id;
    render();
}

function skipTx(id) {
    const t = S.txns.find(x => x.id === id);
    if (!t || t.type !== 'SIP' || isSkipped(t)) return;
    if (!confirm('Skip only this SIP transaction? The recurring SIP schedule will remain active.')) return;

    t.status = 'Skipped';
    if (S.navMismatch) delete S.navMismatch[id];
    editTxId = null;
    save();
    render();
    toast('SIP transaction marked as skipped');
}

async function txDateChanged(id) {
    const dateEl = document.getElementById('etx_date_' + id);
    const navEl  = document.getElementById('etx_nav_' + id);
    if (!dateEl || !navEl) return;
    const t = S.txns.find(x => x.id === id);
    if (!t) return;
    const newDate = dateEl.value;
    if (!newDate) return;
    navEl.placeholder = 'Fetching…';
    try {
        const fetched = await navOn(t.code, newDate);
        if (fetched) { navEl.value = fetched; navEl.placeholder = 'NAV'; }
        else navEl.placeholder = 'Not found';
    } catch { navEl.placeholder = 'Error'; }
}

function saveTx(id) {
    const t = S.txns.find(x => x.id === id);
    if (!t) return;
    const date  = document.getElementById('etx_date_' + id).value;
    const nav   = parseFloat(document.getElementById('etx_nav_' + id).value);
    const amountValue = document.getElementById('etx_amt_' + id).value.trim();
    const unitsValue = document.getElementById('etx_units_' + id).value.trim();
    let amt = amountValue === '' ? null : Number(amountValue);
    let units = unitsValue === '' ? null : Number(unitsValue);
    const type  = document.getElementById('etx_type_' + id).value;
    if (!date || !Number.isFinite(nav) || nav <= 0 ||
        (amt !== null && (!Number.isFinite(amt) || amt <= 0)) ||
        (amt === null && units !== null && (!Number.isFinite(units) || units <= 0)) ||
        (amt === null && units === null)) {
        return toast('Fill date, NAV and either amount or units');
    }
    if (amt === null) amt = nav * units;
    else units = amt / nav;
    const out = OUT.includes(type);
    t.date   = date;
    t.type   = type;
    t.nav    = nav;
    t.amount = Math.abs(amt) * (out ? -1 : 1);
    t.units  = +(Math.abs(units) * (out ? -1 : 1)).toFixed(4);
    editTxId = null;
    save();
    render();
    toast('Transaction updated');
}

/* ---------- SIP / SWP SCHEDULER ---------- */

function scheduledTransactionDate(date) {
    const d = new Date(date + 'T12:00:00Z');
    const day = d.getUTCDay();

    if (day === 6) d.setUTCDate(d.getUTCDate() + 2);
    else if (day === 0) d.setUTCDate(d.getUTCDate() + 1);

    return iso(d);
}

async function runDue(manual) {
    let n = 0;
    const td = today();
    const tdDate = new Date(td + 'T12:00:00Z');

    for (const s of S.sips.filter(s => s.active)) {
        const key = [s.folio, s.code, s.type, s.day].join('|');

        const last = S.txns
            .filter(t =>
                t.folio === s.folio &&
                t.code === s.code &&
                t.type === s.type
            )
            .map(t => t.date)
            .sort()
            .pop();

        const from = [S.ran[key], last].filter(Boolean).sort().pop();
        const monthStart = new Date(
            Date.UTC(tdDate.getUTCFullYear(), tdDate.getUTCMonth(), 1)
        );
        const d = new Date((from || iso(monthStart)) + 'T12:00:00Z');
        let ok = true;

        if (from) d.setUTCDate(d.getUTCDate() + 1);
        if (d > monthStart) d.setTime(monthStart.getTime());

        for (; iso(d) <= td; d.setUTCDate(d.getUTCDate() + 1)) {
            const ld = new Date(
                Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)
            ).getUTCDate();

            if (d.getUTCDate() !== Math.min(s.day, ld)) continue;

            const scheduledDate = iso(d);
            const transactionDate = scheduledTransactionDate(scheduledDate);
            if (S.txns.some(t =>
                t.folio === s.folio &&
                t.code === s.code &&
                t.type === s.type &&
                t.date === transactionDate
            )) continue;

            let nav;
            try {
                nav = await navOn(s.code, transactionDate);
            } catch { }

            nav = nav || (S.navs[s.code] || {}).latest;

            if (!nav) {
                ok = false;
                toast('NAV missing for ' + s.name);
                break;
            }

            S.txns.push(mk({
                id: nextId('AUTO'),
                date: transactionDate,
                code: s.code,
                folio: s.folio,
                type: s.type,
                amount: s.amount,
                nav,
                status: 'Executed Automatically'
            }));

            n++;
        }

        if (ok) S.ran[key] = td;
    }

    save();

    if (n || manual) {
        toast(n ? `${n} SIP/SWP transaction(s) logged` : 'Nothing due');
    }

    render();
}

function addSip(e) {
    e.preventDefault();

    const f = S.funds[+$('#sf').value];

    S.sips.push({
        code: f.code,
        name: f.name,
        amc: f.amc,
        type: $('#st').value,
        day: +$('#sd').value,
        amount: +$('#sa').value,
        folio: f.folio,
        active: true
    });

    save();
    render();
}

const togSip = i => {
    S.sips[i].active = !S.sips[i].active;
    save();
    render();
};

const delSip = i => {
    if (confirm('Delete this schedule?')) {
        const old = S.sips[i];
        S.sips.splice(i, 1);
        save();

        if (remoteReady) {
            sb.from('mf_sip_schedules')
                .delete()
                .eq('schedule_id', sipId(old))
                .then(({ error }) => {
                    if (error) console.error('Supabase delete schedule:', error.message);
                });
        }

        render();
    }
};

let editSipIdx = null;

function editSip(i) {
    editSipIdx = (editSipIdx === i) ? null : i;
    render();
}

function saveSip(i) {
    const s = S.sips[i];
    if (!s) return;
    const fi  = parseInt(document.getElementById('esip_fund_' + i).value, 10);
    const f   = S.funds[fi];
    const typ = document.getElementById('esip_type_' + i).value;
    const day = parseInt(document.getElementById('esip_day_' + i).value, 10);
    const amt = parseFloat(document.getElementById('esip_amt_' + i).value);
    if (!f || !typ || !(day >= 1 && day <= 31) || !(amt > 0)) return toast('Fill all fields correctly');
    s.code   = f.code;
    s.name   = f.name;
    s.amc    = f.amc;
    s.folio  = f.folio;
    s.type   = typ;
    s.day    = day;
    s.amount = amt;
    editSipIdx = null;
    save();
    render();
    toast('Schedule updated');
}

let editFundIdx = null;

function editFund(i) {
    editFundIdx = editFundIdx === i ? null : i;
    render();
}

function saveFund(i) {
    const f = S.funds[i];
    if (!f) return;

    f.portfolio = fs(document.getElementById('efund_portfolio_' + i).value);
    f.name = document.getElementById('efund_name_' + i).value.trim();
    f.amc = document.getElementById('efund_amc_' + i).value.trim();
    f.distributor = document.getElementById('efund_distributor_' + i).value.trim();
    f.plan = document.getElementById('efund_plan_' + i).value.trim();
    f.option = document.getElementById('efund_option_' + i).value.trim();
    f.category = document.getElementById('efund_category_' + i).value.trim();

    editFundIdx = null;
    save();
    render();
    toast('Fund updated');
}

let editDistributorIdx = null, editSchemeKey = null, expandedDistributorIdx = null;

function ensureDistributorCatalog() {
    let changed = false;
    if (!Array.isArray(S.distributors)) {
        S.distributors = [];
        changed = true;
    }

    S.distributors.forEach(distributor => {
        if (typeof distributor.showInSelector !== 'boolean') {
            distributor.showInSelector = S.funds.some(f =>
                String(f.distributor || '').trim().toLowerCase() === distributor.name.toLowerCase()
            );
            changed = true;
        }

        if (!Array.isArray(distributor.schemes)) {
            distributor.schemes = [];
            changed = true;
        }

        distributor.schemes = distributor.schemes.map(scheme => {
            if (typeof scheme === 'string') {
                changed = true;
                return { name: scheme, portfolio: '' };
            }
            return scheme;
        });
    });

    S.funds.forEach(f => {
        const name = String(f.distributor || '').trim();
        if (!name) return;

        let distributor = S.distributors.find(d => d.name.toLowerCase() === name.toLowerCase());
        if (!distributor) {
            distributor = { name, schemes: [], showInSelector: true };
            S.distributors.push(distributor);
            changed = true;
        }

        const scheme = String(f.name || '').trim();
        const portfolio = fs(f.portfolio);
        const existingScheme = distributor.schemes.find(s =>
            s.name.toLowerCase() === scheme.toLowerCase()
        );
        if (scheme && existingScheme && !existingScheme.portfolio && portfolio) {
            existingScheme.portfolio = portfolio;
            changed = true;
        } else if (scheme && !distributor.schemes.some(s =>
            s.name.toLowerCase() === scheme.toLowerCase() &&
            s.portfolio === portfolio
        )) {
            distributor.schemes.push({ name: scheme, portfolio });
            changed = true;
        }
    });

    return changed;
}

function addDistributor(e) {
    e.preventDefault();
    const name = $('#newDistributor').value.trim();
    if (!name) return toast('Enter a distributor name');
    if (S.distributors.some(d => d.name.toLowerCase() === name.toLowerCase())) {
        return toast('That distributor already exists');
    }

    S.distributors.push({ name, schemes: [], showInSelector: false });
    expandedDistributorIdx = S.distributors.length - 1;
    save();
    render();
    toast('Distributor added');
}

function editDistributor(i) {
    editDistributorIdx = editDistributorIdx === i ? null : i;
    editSchemeKey = null;
    expandedDistributorIdx = i;
    render();
}

function toggleDistributorAccordion(i, open) {
    if (open) {
        expandedDistributorIdx = i;
        document.querySelectorAll('.distributor-accordion').forEach((accordion, index) => {
            if (index !== i) accordion.open = false;
        });
    } else if (expandedDistributorIdx === i) {
        expandedDistributorIdx = null;
    }
}

function toggleDistributorSelector(i) {
    const distributor = S.distributors[i];
    if (!distributor) return;
    distributor.showInSelector = !distributor.showInSelector;
    expandedDistributorIdx = i;
    save();
    render();
}

function saveDistributor(i) {
    const distributor = S.distributors[i];
    if (!distributor) return;
    const name = document.getElementById('edistributor_' + i).value.trim();
    if (!name) return toast('Enter a distributor name');
    if (S.distributors.some((d, index) =>
        index !== i && d.name.toLowerCase() === name.toLowerCase()
    )) return toast('That distributor already exists');

    const oldName = distributor.name;
    distributor.name = name;
    S.funds.forEach(f => {
        if (String(f.distributor || '').toLowerCase() === oldName.toLowerCase()) {
            f.distributor = name;
        }
    });
    editDistributorIdx = null;
    expandedDistributorIdx = i;
    save();
    render();
    toast('Distributor updated');
}

function deleteDistributor(i) {
    const distributor = S.distributors[i];
    if (!distributor) return;
    const linkedFunds = S.funds.filter(f =>
        String(f.distributor || '').trim().toLowerCase() === distributor.name.toLowerCase()
    );
    const message = `Delete distributor "${distributor.name}"? ${linkedFunds.length} linked fund record(s) will be kept, but their distributor association will be cleared. Transactions and schedules will be kept.`;
    if (!confirm(message)) return;

    linkedFunds.forEach(f => { f.distributor = ''; });
    S.distributors.splice(i, 1);
    editDistributorIdx = null;
    editSchemeKey = null;
    expandedDistributorIdx = S.distributors.length
        ? Math.min(i, S.distributors.length - 1)
        : null;
    save();
    render();
    toast('Distributor deleted; fund history was kept');
}

async function addScheme(e, i) {
    e.preventDefault();
    const distributor = S.distributors[i];
    if (!distributor) return;
    const input = document.getElementById('newScheme_' + i);
    const schemeInput = input.value.trim();
    const portfolio = document.getElementById('newSchemePortfolio_' + i).value;
    const folio = fs(document.getElementById('newSchemeFolio_' + i).value);
    const schemeCodeInput = document.getElementById('newSchemeCode_' + i).value.trim();
    if (!schemeInput) return toast('Enter a scheme name or AMFI number');
    if (!portfolio) return toast('Select a portfolio');
    if (!folio) return toast('Enter a folio number');

    const code = /^\d+$/.test(schemeInput) ? Number(schemeInput) : Number(schemeCodeInput);
    if (!Number.isSafeInteger(code) || code <= 0) {
        return toast('Enter a valid AMFI number, or provide one with the scheme name');
    }

    let name;
    try {
        name = await schemeNameFromInput(schemeInput);
    } catch (error) {
        return toast(error.message || 'Could not look up that AMFI number');
    }
    if (S.funds.some(f => fs(f.folio) === folio && +f.code === code)) {
        return toast('That scheme already exists for this folio');
    }

    if (!distributor.schemes.some(s =>
        s.name.toLowerCase() === name.toLowerCase() && s.portfolio === portfolio
    )) {
        distributor.schemes.push({ name, portfolio });
    }
    S.funds.push({
        distributor: distributor.name,
        folio,
        portfolio,
        code,
        name,
        amc: '',
        category: '',
        plan: '',
        option: ''
    });
    expandedDistributorIdx = i;
    save();
    render();
    toast('Scheme added to portfolio and distributor');
}

function deleteScheme(i, j) {
    const distributor = S.distributors[i];
    const scheme = distributor && distributor.schemes[j];
    if (!scheme) return;
    const linkedFunds = S.funds.filter(f =>
        String(f.distributor || '').trim().toLowerCase() === distributor.name.toLowerCase() &&
        String(f.name || '').trim().toLowerCase() === scheme.name.toLowerCase() &&
        (!scheme.portfolio || fs(f.portfolio) === scheme.portfolio)
    );
    const portfolioLabel = scheme.portfolio ? ` in portfolio "${scheme.portfolio}"` : '';
    const message = `Delete "${scheme.name}"${portfolioLabel} from ${distributor.name}? ${linkedFunds.length} linked fund record(s) will be kept, but their distributor association will be cleared. Transactions and schedules will be kept.`;
    if (!confirm(message)) return;

    linkedFunds.forEach(f => { f.distributor = ''; });
    distributor.schemes.splice(j, 1);
    editSchemeKey = null;
    expandedDistributorIdx = i;
    save();
    render();
    toast('Scheme deleted; fund history was kept');
}

function editScheme(i, j) {
    editSchemeKey = `${i}|${j}`;
    editDistributorIdx = null;
    expandedDistributorIdx = i;
    render();
}

async function saveScheme(i, j) {
    const distributor = S.distributors[i];
    if (!distributor || !distributor.schemes[j]) return;
    const input = document.getElementById(`escheme_${i}_${j}`);
    if (!input.value.trim()) return toast('Enter a scheme name or AMFI number');
    let name;
    try {
        name = await schemeNameFromInput(input.value);
    } catch (error) {
        return toast(error.message || 'Could not look up that AMFI number');
    }
    if (distributor.schemes.some((scheme, index) =>
        index !== j &&
        scheme.name.toLowerCase() === name.toLowerCase() &&
        scheme.portfolio === distributor.schemes[j].portfolio
    )) return toast('That scheme already exists for this portfolio');

    const oldScheme = distributor.schemes[j];
    const oldName = oldScheme.name;
    const affectedFunds = S.funds.filter(f =>
        String(f.distributor || '').toLowerCase() === distributor.name.toLowerCase() &&
        String(f.name || '').toLowerCase() === oldName.toLowerCase() &&
        (!oldScheme.portfolio || fs(f.portfolio) === oldScheme.portfolio)
    );
    distributor.schemes[j].name = name;
    affectedFunds.forEach(f => {
        f.name = name;
        S.txns.filter(t => t.folio === f.folio && t.code === f.code)
            .forEach(t => { t.name = name; });
        S.sips.filter(s => s.folio === f.folio && s.code === f.code)
            .forEach(s => { s.name = name; });
    });

    editSchemeKey = null;
    expandedDistributorIdx = i;
    save();
    render();
    toast('Scheme updated');
}


/* ---------- EXCEL: WORKBOOK LOAD AND IMPORT ---------- */

async function loadWb(file) {
    const wb = XLSX.read(await file.arrayBuffer(), { cellDates: true });
    const R = n => wb.Sheets[n]
        ? XLSX.utils.sheet_to_json(wb.Sheets[n], { defval: '' })
        : [];

    S.funds = R('Funds')
        .filter(r => r['Scheme Code'])
        .map(r => ({
            folio: fs(r['Folio No']),
            portfolio: r['Portfolio ID'],
            code: +r['Scheme Code'],
            name: r['Scheme Name'],
            amc: r['AMC Name'],
            category: r.Category,
            distributor: r.Distributor || '',
            plan: r.Plan || '',
            option: r.Option || ''
        }));

    S.txns = R('Transactions')
        .filter(r => r['Scheme Code'] && r.Date)
        .map(r => {
            const type = typ(r.Type) || String(r.Type || '').trim();
            const out = OUT.includes(type);
            const amt = Math.abs(+r.Amount || 0) * (out ? -1 : 1);
            const nav = +r.NAV || 0;

            let unt = +r.Units;
            if (!unt && nav) unt = Math.abs(amt) / nav;
            unt = Math.abs(unt || 0) * (out ? -1 : 1);

            return {
                id: String(r['Transaction ID'] || nextId()),
                date: toISO(r.Date),
                code: +r['Scheme Code'],
                name: r['Scheme Name'],
                amc: r.AMC,
                type,
                amount: amt,
                nav,
                units: +unt.toFixed(4),
                folio: fs(r['Folio No']),
                status: r.Status
            };
        });

    S.sips = R('SIP')
        .filter(r => r['Scheme Code'])
        .map(r => ({
            code: +r['Scheme Code'],
            name: r['Scheme Name'],
            amc: r['AMC Name'],
            type: typ(r.Type) || String(r.Type || '').trim(),
            day: +r['SIP Date'],
            amount: Math.abs(+r.Amount),
            folio: fs(r['Folio No']),
            active:
                String(r.Active).trim().toUpperCase() === 'TRUE' ||
                String(r.Active).trim().toUpperCase() === 'YES' ||
                r.Active === true ||
                r.Active === 1
        }));

    S.navs = {};

    R('NAV_Data').forEach(r => {
        S.navs[+r['Scheme Code']] = {
            latest: +r['Latest NAV'],
            prev: +r['Previous NAV']
        };
    });

    S.ran = {};
    seq = 0;
    autoSeq = 0;
    save();

    toast(`Loaded ${S.funds.length} funds, ${S.txns.length} transactions, ${S.sips.length} SIP/SWP`);
    render();
    refreshNav();
}

const norm = k => String(k).toLowerCase().replace(/[^a-z]/g, '');
const sq = t => t.toLowerCase().replace(/[^a-z]/g, '');

const typ = v =>
    TYPES.find(t => sq(t) === norm(v)) ||
    ({
        purchase: 'Lumpsum',
        buy: 'Lumpsum',
        redeem: 'Redemption',
        sell: 'Redemption',
        withdrawal: 'SWP'
    })[norm(v)] ||
    null;

async function parseImp(file) {
    const wb = XLSX.read(await file.arrayBuffer(), { cellDates: true });
    const raw = XLSX.utils.sheet_to_json(
        wb.Sheets[wb.SheetNames[0]],
        { defval: '' }
    );

    pend = [];
    toast('Reading ' + raw.length + ' rows…');

    for (const [i, r0] of raw.entries()) {
        const r = {};
        for (const k in r0) r[norm(k)] = r0[k];

        const o = {
            row: i + 2,
            date: toISO(r.date),
            code: +r.schemecode,
            type: typ(r.type),
            amount: Math.abs(+r.amount),
            nav: +r.nav || 0,
            units: Math.abs(+r.units) || 0,
            folio: fs(r.foliono),
            pf: r.portfolioid,
            name: r.schemename,
            amc: r.amc,
            status: r.status,
            err: ''
        };

        if (!o.date) o.err = 'Bad date';
        else if (!o.code) o.err = 'No scheme code';
        else if (!o.type) o.err = 'Unknown type';
        else if (!(o.amount > 0)) o.err = 'Bad amount';

        if (!o.err && !o.folio) {
            const c = S.funds.filter(f => f.code === o.code);

            if (c.length === 1) o.folio = c[0].folio;
            else o.err = c.length
                ? 'Several folios — fill Folio No'
                : 'Unknown scheme — give Folio No + Portfolio ID';
        }

        if (!o.err &&
            !S.funds.some(f => f.code === o.code && f.folio === o.folio) &&
            !o.pf) {
            o.err = 'New fund — give Portfolio ID';
        }

        if (!o.err && !o.nav) {
            try {
                o.nav = await navOn(o.code, o.date) || 0;
            } catch { }

            if (!o.nav) o.err = 'NAV not found — fill NAV';
        }

        if (!o.err && S.txns.some(t =>
            t.date === o.date &&
            t.code === o.code &&
            t.folio === o.folio &&
            t.type === o.type &&
            Math.abs(Math.abs(t.amount) - o.amount) < .01
        )) {
            o.err = 'Duplicate — will skip';
        }

        pend.push(o);
    }

    render();
}

function commitImp() {
    let n = 0;

    for (const o of pend.filter(o => !o.err)) {
        if (!S.funds.some(f => f.code === o.code && f.folio === o.folio)) {
            S.funds.push({
                folio: o.folio,
                portfolio: o.pf,
                code: o.code,
                name: o.name || 'Scheme ' + o.code,
                amc: o.amc || '',
                category: ''
            });
        }

        S.txns.push(mk({ ...o, status: o.status || 'Imported' }));
        n++;
    }

    pend = [];
    save();
    tab = 'tx';
    location.hash = 'tx';
    toast(n + ' transactions imported');
    render();
}

function template() {
    const ws = XLSX.utils.json_to_sheet([{
        Date: '07-05-2024',
        'Scheme Code': 120833,
        'Scheme Name': '',
        AMC: '',
        Type: 'Lumpsum',
        Amount: 25000,
        'Folio No': '',
        Status: '',
        'Portfolio ID': ''
    }]);

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Past Transactions');
    XLSX.writeFile(wb, 'MF_Past_Transactions_Template.xlsx');
}

function templateFunds() {
    const ws = XLSX.utils.json_to_sheet([{
        Distributor: '',
        'Folio No': '',
        'Portfolio ID': '',
        'Scheme Code': 120833,
        'Scheme Name': '',
        'AMC Name': '',
        Plan: '',
        Option: '',
        Category: ''
    }]);

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Funds');
    XLSX.writeFile(wb, 'MF_Funds_Template.xlsx');
}

async function parseImpFunds(file) {
    const wb = XLSX.read(await file.arrayBuffer(), { cellDates: true });
    const raw = XLSX.utils.sheet_to_json(
        wb.Sheets[wb.SheetNames[0]],
        { defval: '' }
    );

    let n = 0, u = 0;

    for (const r0 of raw) {
        const r = {};
        for (const k in r0) r[norm(k)] = r0[k];

        const code = +r.schemecode;
        const folio = fs(r.foliono);

        if (!code || !folio) continue;

        const f = S.funds.find(x => x.code === code && x.folio === folio);

        if (f) {
            if (r.distributor) f.distributor = String(r0['Distributor'] || r.distributor);
            if (r.portfolioid) f.portfolio = fs(r0['Portfolio ID'] || r.portfolioid);
            if (r.schemename) f.name = String(r0['Scheme Name'] || r.schemename);
            if (r.amcname) f.amc = String(r0['AMC Name'] || r.amcname);
            if (r.plan) f.plan = String(r0['Plan'] || r.plan);
            if (r.option) f.option = String(r0['Option'] || r.option);
            if (r.category) f.category = String(r0['Category'] || r.category);
            u++;
        } else {
            S.funds.push({
                distributor: String(r0['Distributor'] || r.distributor || ''),
                folio,
                portfolio: fs(r0['Portfolio ID'] || r.portfolioid || ''),
                code,
                name: String(r0['Scheme Name'] || r.schemename || ''),
                amc: String(r0['AMC Name'] || r.amcname || ''),
                plan: String(r0['Plan'] || r.plan || ''),
                option: String(r0['Option'] || r.option || ''),
                category: String(r0['Category'] || r.category || '')
            });

            n++;
        }
    }

    save();
    toast(`${n} funds added, ${u} updated`);
    render();
}

function exportWb() {
    const wb = XLSX.utils.book_new();

    XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(S.funds.map(f => ({
            Distributor: f.distributor,
            'Folio No': f.folio,
            'Portfolio ID': f.portfolio,
            'Scheme Code': f.code,
            'Scheme Name': f.name,
            'AMC Name': f.amc,
            Plan: f.plan,
            Option: f.option,
            Category: f.category
        }))),
        'Funds'
    );

    XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(S.txns.map(t => ({
            'Transaction ID': t.id,
            Date: formatDate(t.date),
            'Scheme Code': t.code,
            'Scheme Name': fundNameOf(t.folio, t.code, t.name),
            AMC: t.amc,
            Type: t.type,
            Amount: Math.abs(t.amount),
            NAV: t.nav,
            Units: Math.abs(t.units),
            'Folio No': t.folio,
            Status: t.status,
            'Portfolio ID': pfOf(t.folio, t.code)
        }))),
        'Transactions'
    );

    XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(S.sips.map(s => ({
            'Scheme Code': s.code,
            'Scheme Name': s.name,
            'AMC Name': s.amc,
            Type: s.type,
            'SIP Date': s.day,
            Amount: Math.abs(s.amount),
            'Folio No': s.folio,
            Active: s.active ? 'TRUE' : 'FALSE'
        }))),
        'SIP'
    );

    XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(
            Object.entries(S.navs).map(([c, n]) => ({
                'Scheme Code': +c,
                'Latest NAV': n.latest,
                'Previous NAV': n.prev
            }))
        ),
        'NAV_Data'
    );

    XLSX.writeFile(wb, 'Main_Mutual_Fund_Portfolio_Manager_Export.xlsx');
}

/* ---------- VIEWS ---------- */

let txPage = 0, txFlt = {}, txSort = { k: 'date', d: -1 }, fltTimer;

function updFlt(k, v) {
    txFlt[k] = v;
    txPage = 0;
    clearTimeout(fltTimer);

    fltTimer = setTimeout(() => {
        render();

        setTimeout(() => {
            const el = $('#flt_' + k);
            if (el) {
                el.focus();
                if (el.selectionStart !== undefined) {
                    el.selectionStart = el.selectionEnd = el.value.length;
                }
            }
        }, 10);
    }, 300);
}

function setSort(k) {
    if (txSort.k === k) txSort.d *= -1;
    else txSort = { k, d: 1 };

    txPage = 0;
    render();
}

const fopts = () => m(
    S.funds,
    (f, i) => `<option value="${i}">${esc(f.portfolio)} · ${esc(f.name)} · ${esc(f.folio)}</option>`
);

const V = {
    dash() {
        const H = hold(), A = agg(H);
        const act = t => S.sips
            .filter(s =>
                s.active &&
                s.type === t &&
                (!PF() || pfOf(s.folio, s.code) === PF())
            )
            .reduce((a, s) => a + s.amount, 0);

        const pfs = [...new Set(H.map(h => h.portfolio))];
        const c = (l, v, k = '') =>
            `<div class="card"><small>${l}</small><b class="${k}">${v}</b></div>`;

        return `<div class="cards">${c('Net invested', inr(A.inv)) +
            c('Current value', inr(A.val)) +
            c('Gain / loss', inr(A.gain), cl(A.gain)) +
            c('Return', pc(A.ret), cl(A.ret)) +
            c('XIRR', pc(A.xirr), cl(A.xirr)) +
            c('1D change', inr(A.d1) + ' · ' + pc(A.d1p), cl(A.d1)) +
            c('Active SIP / month', inr(act('SIP'))) +
            c('Active SWP / month', inr(act('SWP')))
            }</div><h3>By portfolio</h3>` +
            tbl(
                ['Portfolio', 'Invested', 'Value', 'Gain / loss', 'Return', 'XIRR', '1D change'],
                pfs.map(p => {
                    const a = agg(H.filter(h => h.portfolio === p));
                    return [
                        esc(p),
                        inr(a.inv),
                        inr(a.val),
                        span(a.gain, inr(a.gain)),
                        pc(a.ret),
                        pc(a.xirr),
                        span(a.d1, inr(a.d1) + ' (' + pc(a.d1p) + ')')
                    ];
                })
            );
    },

    hold() {
        return tbl(
            ['Portfolio', 'Scheme', 'Units', 'Avg NAV', 'NAV', '1D %', 'Invested', 'Value', 'P/L', 'Return', 'XIRR'],
            hold().sort((a, b) => b.val - a.val).map(h => [
                esc(h.portfolio),
                `${esc(fundNameOf(h.folio, h.code, h.name))}<small>${esc(h.folio)}</small>`,
                n4(h.units),
                h.units > 0 ? (h.inv / h.units).toFixed(2) : '—',
                h.nav.toFixed(4),
                span(h.nav - h.prev, pc(h.prev ? (h.nav - h.prev) / h.prev : 0)),
                inr(h.inv),
                inr(h.val),
                span(h.gain, inr(h.gain)),
                span(h.ret, pc(h.ret)),
                pc(h.xirr)
            ])
        );
    },

    tx() {
        let r = S.txns.filter(t => !PF() || pfOf(t.folio, t.code) === PF());
        const fv = v => v != null ? String(v).toLowerCase() : '';

        r = r.filter(t => {
            if (txFlt.date && !fv(t.date).includes(fv(txFlt.date))) return false;
            if (txFlt.name && !fv(fundNameOf(t.folio, t.code, t.name)).includes(fv(txFlt.name))) return false;
            if (txFlt.type && t.type !== txFlt.type) return false;
            if (txFlt.folio && !fv(t.folio).includes(fv(txFlt.folio))) return false;
            if (txFlt.portfolio && pfOf(t.folio, t.code) !== txFlt.portfolio) return false;
            return true;
        });

        r = r.sort((a, b) => {
            let va = a[txSort.k], vb = b[txSort.k];

            if (txSort.k === 'portfolio') {
                va = pfOf(a.folio, a.code);
                vb = pfOf(b.folio, b.code);
            }

            const cmp = typeof va === 'string'
                ? va.localeCompare(vb)
                : (va > vb ? 1 : va < vb ? -1 : 0);

            return cmp !== 0 ? cmp * txSort.d : b.id.localeCompare(a.id);
        });

        const sz = 50, pages = Math.ceil(r.length / sz);
        if (txPage >= pages) txPage = Math.max(0, pages - 1);

        const pd = r.slice(txPage * sz, (txPage + 1) * sz);

        const is = 'width:100%;min-width:60px;font-weight:normal;padding:4px;margin-top:4px;box-sizing:border-box';
        const stop = 'onclick="event.stopPropagation()"';

        const flds = [
            ['date', 'Date', `<input type="date" id="flt_date" style="${is}" value="${txFlt.date || ''}" onchange="updFlt('date', this.value)" ${stop}>`],
            ['name', 'Scheme', `<input id="flt_name" style="${is}" placeholder="a-z" value="${txFlt.name || ''}" oninput="updFlt('name', this.value)" ${stop}>`],
            ['type', 'Type', `<select id="flt_type" style="${is}" onchange="updFlt('type', this.value)" ${stop}><option value="">All</option>${m(TYPES, t => `<option ${txFlt.type === t ? 'selected' : ''}>${t}</option>`)}</select>`],
            ['amount', 'Amount', ''],
            ['nav', 'NAV', ''],
            ['units', 'Units', ''],
            ['folio', 'Folio', `<input id="flt_folio" style="${is}" placeholder="Folio" value="${txFlt.folio || ''}" oninput="updFlt('folio', this.value)" ${stop}>`],
            ['portfolio', 'Portfolio', `<select id="flt_portfolio" style="${is}" onchange="updFlt('portfolio', this.value)" ${stop}><option value="">All</option>${m([...new Set(S.funds.map(f => f.portfolio).filter(Boolean))], p => `<option${txFlt.portfolio === p ? ' selected' : ''}>${esc(p)}</option>`)}</select>`],
            ['id', 'ID', '']
        ];

        const tblTx = `<div class="tw"><table><thead><tr>${m(flds, f => `<th style="cursor:pointer;vertical-align:top" onclick="setSort('${f[0]}')">${f[1]} ${txSort.k === f[0] ? (txSort.d === 1 ? '▲' : '▼') : ''}${f[2] ? '<br>' + f[2] : ''}</th>`)}<th></th></tr></thead><tbody>` +
            pd.map(t => {
                const isEditing = editTxId === t.id;
                const mm = (S.navMismatch || {})[t.id];
                const navCell = mm
                    ? `<span class="nav-ok">${t.nav}</span> <span class="nav-badge" title="Was ${mm.stored.toFixed(4)} → corrected to ${mm.correct.toFixed(4)}">⚠️ fixed</span>`
                    : String(t.nav);
                const typeCell = isSkipped(t)
                    ? `${esc(t.type)} <small class="muted">Skipped</small>`
                    : esc(t.type);
                const dataRow = `<tr><td>${formatDate(t.date)}</td><td>${esc(fundNameOf(t.folio, t.code, t.name))}</td><td>${typeCell}</td><td>${span(t.amount, inr(t.amount))}</td><td>${navCell}</td><td>${n4(t.units)}</td><td>${esc(t.folio)}</td><td>${esc(pfOf(t.folio, t.code))}</td><td>${esc(t.id)}</td><td style="white-space:nowrap"><button onclick="editTx('${t.id}')" title="Edit" style="margin-right:4px">✏️</button><button onclick="delTx('${t.id}')" title="Delete">✕</button></td></tr>`;
                const editRow = isEditing ? `<tr class="edit-row"><td colspan="10"><div class="edit-inline"><label>Date<input type="date" id="etx_date_${t.id}" value="${t.date}" onchange="txDateChanged('${t.id}')"></label><label>Type<select id="etx_type_${t.id}">${m(TYPES, tp => `<option${tp === t.type ? ' selected' : ''}>${tp}</option>`)}</select></label><label>Amount ₹<input type="number" id="etx_amt_${t.id}" step="0.01" min="0" value="${Math.abs(t.amount)}"></label><label>NAV<input type="number" id="etx_nav_${t.id}" step="0.0001" min="0" value="${t.nav}" placeholder="NAV"></label><label>Units<input type="number" id="etx_units_${t.id}" step="0.0001" min="0" value="${Math.abs(t.units)}"></label><button class="p" onclick="saveTx('${t.id}')">💾 Save</button>${t.type === 'SIP' && !isSkipped(t) ? `<button onclick="skipTx('${t.id}')">Skip this SIP</button>` : ''}<button onclick="editTx('${t.id}')">Cancel</button></div></td></tr>` : '';
                return dataRow + editRow;
            }).join('') +
            `</tbody></table></div>`;

        const pg = pages > 1 ? `<div class="row" style="align-items:center;margin-top:10px">
      <button onclick="txPage=0;render()" ${txPage === 0 ? 'disabled' : ''}>«</button>
      <button onclick="txPage--;render()" ${txPage === 0 ? 'disabled' : ''}>‹</button>
      <span class="muted" style="margin:0 10px">Page ${txPage + 1} of ${pages}</span>
      <button onclick="txPage++;render()" ${txPage === pages - 1 ? 'disabled' : ''}>›</button>
      <button onclick="txPage=${pages - 1};render()" ${txPage === pages - 1 ? 'disabled' : ''}>»</button>
    </div>` : '';

        return `<form class="row" onsubmit="addTx(event)"><input type="date" id="fd" value="${today()}" required><select id="ff" onchange="txEntryChanged()">${fopts()}</select><select id="ft" onchange="txEntryChanged()">${m(TYPES, t => `<option>${t}</option>`)}</select><select id="fmode" aria-label="Redemption entry method" onchange="txEntryChanged()" hidden><option value="amount">Amount</option><option value="units">Units</option></select><input id="fa" type="number" step="0.01" min="0" placeholder="Amount ₹" required><input id="fu" type="number" step="0.0001" min="0" placeholder="Units" hidden><span id="favailable" class="muted" style="align-self:center" hidden></span><input id="fn" type="number" step="0.0001" placeholder="NAV (auto if blank)"><button class="p">Add</button></form>` +
            tblTx + pg + `<p class="muted" style="margin-top:10px">Showing ${pd.length} of ${r.length} transactions (Total: ${S.txns.length})</p>`;
    },

    sip() {
        const sipRows = S.sips
            .map((s, i) => ({ s, i }))
            .filter(({ s }) => !PF() || pfOf(s.folio, s.code) === PF());

        const sipTableRows = sipRows.map(({ s, i }) => {
            const isEditing = editSipIdx === i;
            const dataRow = [
                `<input type="checkbox" ${s.active ? 'checked' : ''} onchange="togSip(${i})">`,
                esc(fundNameOf(s.folio, s.code, s.name)),
                s.type,
                s.day,
                span(s.type === 'SWP' ? -1 : 1, inr(s.amount)),
                esc(s.folio),
                esc(pfOf(s.folio, s.code)),
                `<button onclick="editSip(${i})" title="Edit" style="margin-right:4px">✏️</button><button onclick="delSip(${i})" title="Delete">✕</button>`
            ];
            const editRow = isEditing ? `<tr class="edit-row"><td colspan="8"><div class="edit-inline">
  <label>Fund<select id="esip_fund_${i}">${m(S.funds, (f, fi) => `<option value="${fi}"${f.code === s.code && f.folio === s.folio ? ' selected' : ''}>${f.portfolio} · ${f.name} · ${f.folio}</option>`)}</select></label>
  <label>Type<select id="esip_type_${i}"><option${s.type==='SIP'?' selected':''}>SIP</option><option${s.type==='SWP'?' selected':''}>SWP</option></select></label>
  <label>Day<input type="number" id="esip_day_${i}" min="1" max="31" value="${s.day}"></label>
  <label>Amount ₹<input type="number" id="esip_amt_${i}" step="0.01" min="0" value="${s.amount}"></label>
  <button class="p" onclick="saveSip(${i})">💾 Save</button>
  <button onclick="editSip(${i})">Cancel</button>
</div></td></tr>` : '';
            return { dataRow, editRow };
        });

        // Build custom table with injected edit rows
        const headers = ['Active', 'Scheme', 'Type', 'Day', 'Amount', 'Folio', 'Portfolio', ''];
        const sipTableHtml = `<div class="tw"><table><thead><tr>${m(headers, h => `<th>${h}</th>`)}</tr></thead><tbody>` +
            sipTableRows.map(({ dataRow, editRow }) =>
                `<tr>${m(dataRow, c => `<td>${c}</td>`)}</tr>${editRow}`
            ).join('') +
            `</tbody></table></div>`;

        return `<form class="row" onsubmit="addSip(event)"><select id="sf">${fopts()}</select><select id="st"><option>SIP</option><option>SWP</option></select><input id="sd" type="number" min="1" max="31" placeholder="Day of month" required><input id="sa" type="number" step="0.01" min="0" placeholder="Amount ₹" required><button class="p">Add schedule</button></form>` +
            sipTableHtml;
    },

    nav() {
        return tbl(
            ['Scheme code', 'Scheme', 'Latest NAV', 'Previous', 'Change', 'NAV date'],
            [...new Map(S.funds.map(f => [f.code, f])).values()].map(f => {
                const n = S.navs[f.code] || {};
                return [
                    f.code,
                    f.name,
                    n.latest || '—',
                    n.prev || '—',
                    n.latest ? span(n.latest - n.prev, pc((n.latest - n.prev) / n.prev)) : '—',
                    formatDate(n.date)
                ];
            })
        );
    },

    fund() {
        const funds = S.funds
            .map((f, i) => ({ f, i }))
            .filter(({ f }) => (!PF() || f.portfolio === PF()) && (!DIST() || f.distributor === DIST()));
        const rows = funds.map(({ f, i }) => {
            const dataRow = `<tr><td>${esc(f.portfolio)}</td><td>${f.code}</td><td>${esc(f.name)}</td><td>${esc(f.folio)}</td><td>${esc(f.amc)}</td><td>${esc(f.distributor)}</td><td>${esc(f.plan)}</td><td>${esc(f.option)}</td><td>${esc(f.category)}</td><td><button onclick="editFund(${i})" title="Edit fund">✏️ Edit</button></td></tr>`;
            const editRow = editFundIdx === i ? `<tr class="edit-row"><td colspan="10"><div class="edit-inline">
  <label>Portfolio ID<input id="efund_portfolio_${i}" value="${esc(f.portfolio)}"></label>
  <label>Scheme name<input id="efund_name_${i}" value="${esc(f.name)}"></label>
  <label>AMC<input id="efund_amc_${i}" value="${esc(f.amc)}"></label>
  <label>Distributor<input id="efund_distributor_${i}" value="${esc(f.distributor)}"></label>
  <label>Plan<input id="efund_plan_${i}" value="${esc(f.plan)}"></label>
  <label>Option<input id="efund_option_${i}" value="${esc(f.option)}"></label>
  <label>Category<input id="efund_category_${i}" value="${esc(f.category)}"></label>
  <button class="p" onclick="saveFund(${i})">Save</button>
  <button onclick="editFund(${i})">Cancel</button>
</div></td></tr>` : '';
            return dataRow + editRow;
        });

        return `<h3>Fund directory</h3><div class="tw"><table><thead><tr>${m(['Portfolio ID', 'Scheme code', 'Scheme name', 'Folio', 'AMC', 'Distributor', 'Plan', 'Option', 'Category', ''], h => `<th>${h}</th>`)}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
    },

    dist() {
        const portfolios = [...new Set(
            S.funds.map(f => fs(f.portfolio)).filter(Boolean)
        )];
        const schemeCount = S.distributors.reduce((count, distributor) =>
            count + distributor.schemes.length, 0
        );
        const distributors = S.distributors.map((d, i) => {
            const editingDistributor = editDistributorIdx === i;
            const editingScheme = editSchemeKey && Number(editSchemeKey.split('|')[0]) === i;
            const isOpen = expandedDistributorIdx === i || editingDistributor || editingScheme;
            const distributorEditor = editingDistributor
                ? `<form class="catalog-edit" onsubmit="saveDistributor(${i});return false"><input id="edistributor_${i}" value="${esc(d.name)}" aria-label="Distributor name" required><button class="p">Save</button><button type="button" onclick="editDistributor(${i})">Cancel</button></form>`
                : '';
            const distributorActions = editingDistributor
                ? `<div class="catalog-header-actions"><button type="button" class="danger" onclick="deleteDistributor(${i})">Delete distributor</button></div>`
                : `<div class="catalog-header-actions"><button type="button" onclick="editDistributor(${i})">Rename</button><button type="button" class="danger" onclick="deleteDistributor(${i})">Delete distributor</button></div>`;
            const selectorToggle = `<div class="catalog-visibility">
                <span>Dashboard distributor list</span>
                <button type="button" class="visibility-switch ${d.showInSelector ? 'on' : ''}" role="switch" aria-checked="${d.showInSelector}" aria-label="Show ${esc(d.name)} in the dashboard distributor list" onclick="toggleDistributorSelector(${i})">
                    <span class="visibility-switch-track"><span></span></span>
                    <strong>${d.showInSelector ? 'Shown' : 'Hidden'}</strong>
                </button>
            </div>`;
            const schemes = d.schemes.map((scheme, j) => {
                const editing = editSchemeKey === `${i}|${j}`;
                return `<li>${editing
                    ? `<form class="catalog-edit scheme-edit-form" onsubmit="saveScheme(${i},${j});return false"><input id="escheme_${i}_${j}" value="${esc(scheme.name)}" aria-label="Scheme name or AMFI number" required><button class="p">Save</button><button type="button" onclick="editScheme(${i},${j})">Cancel</button></form>`
                    : `<div class="scheme-item-details"><strong>${esc(scheme.name)}</strong><span class="scheme-portfolio">${scheme.portfolio ? 'Portfolio: ' + esc(scheme.portfolio) : 'Portfolio not assigned'}</span></div><div class="scheme-actions"><button type="button" onclick="editScheme(${i},${j})">Edit</button><button type="button" class="danger" onclick="deleteScheme(${i},${j})">Delete</button></div>`}</li>`;
            }).join('');

            const portfolioOptions = portfolios.map(portfolio =>
                `<option value="${esc(portfolio)}">${esc(portfolio)}</option>`
            ).join('');

            return `<details class="distributor-accordion" ${isOpen ? 'open' : ''} ontoggle="toggleDistributorAccordion(${i}, this.open)">
                <summary>
                    <span class="accordion-summary-copy"><span class="catalog-kicker">Distributor</span><strong>${esc(d.name)}</strong></span>
                    <span class="accordion-count">${d.schemes.length} scheme${d.schemes.length === 1 ? '' : 's'}</span>
                    <span class="accordion-chevron" aria-hidden="true"></span>
                </summary>
                <div class="accordion-content">
                    <div class="distributor-toolbar">
                        <div class="distributor-settings">
                            ${distributorEditor || '<p class="muted">Manage schemes and portfolios for this distributor.</p>'}
                            ${selectorToggle}
                        </div>
                        ${distributorActions}
                    </div>
                    <ul class="scheme-list">${schemes || '<li class="scheme-empty">No schemes yet</li>'}</ul>
                    <form class="catalog-scheme-form" onsubmit="addScheme(event,${i})">
                        <h4>Add scheme</h4>
                        <label>Scheme name or AMFI number<input id="newScheme_${i}" placeholder="e.g. 123456" aria-label="Scheme name or AMFI number" required></label>
                        <label>AMFI code <span class="muted">(if entering a name)</span><input id="newSchemeCode_${i}" type="number" min="1" step="1" placeholder="Optional when using AMFI number" aria-label="AMFI code if entering a name"></label>
                        <label>Portfolio<select id="newSchemePortfolio_${i}" aria-label="Portfolio" required><option value="">Select portfolio</option>${portfolioOptions}</select></label>
                        <label>Folio number<input id="newSchemeFolio_${i}" placeholder="Enter folio number" aria-label="Folio number" required></label>
                        <button class="p" ${portfolios.length ? '' : 'disabled'}>Add scheme</button>
                        ${portfolios.length ? '' : '<p class="muted">Import a fund first to create a portfolio.</p>'}
                    </form>
                </div>
            </details>`;
        }).join('');

        return `<div class="catalog-page">
            <div class="catalog-page-header">
                <div>
                    <span class="catalog-kicker">Portfolio setup</span>
                    <h2>Distributors &amp; schemes</h2>
                    <p class="muted">Choose which distributors appear in the dashboard selector. Hidden distributors stay available here. Deleting a catalog entry preserves funds, transactions, and schedules.</p>
                </div>
                <div class="catalog-summary">
                    <span><strong>${S.distributors.length}</strong> distributors</span>
                    <span><strong>${schemeCount}</strong> schemes</span>
                </div>
            </div>
            <form class="catalog-add-distributor" onsubmit="addDistributor(event)">
                <label for="newDistributor">Add a distributor</label>
                <div class="catalog-add-row">
                    <input id="newDistributor" placeholder="Enter distributor name" aria-label="Distributor name" required>
                    <button class="p">Add distributor</button>
                </div>
            </form>
            <div class="distributor-accordion-list">${distributors || '<p class="empty">No distributors yet. Add one above to get started.</p>'}</div>
        </div>`;
    },

    imp() {
        const ok = pend.filter(o => !o.err).length;

        return `<h3>Import past transactions from Excel / CSV</h3><p class="muted">Columns: <b>Date, Scheme Code, Type, Amount</b> — optional: Scheme Name, AMC, Folio No, Status, Portfolio ID. NAV is fetched and Units are calculated automatically. Blank Folio No works when the scheme has only one folio. Exact duplicates are skipped.</p>
  <div class="row"><button onclick="template()">⬇ Download template</button><label class="btn p">Choose file<input type="file" id="impf" accept=".xlsx,.xls,.csv" hidden></label>${pend.length ? `<button class="p" onclick="commitImp()" ${ok ? '' : 'disabled'}>Import ${ok} valid rows</button>` : ''}</div>` +
            (pend.length ? tbl(
                ['Row', 'Date', 'Scheme', 'Type', 'Amount', 'NAV', 'Folio', 'Result'],
                pend.map(o => [
                    o.row, formatDate(o.date), o.code || '—', o.type || '—',
                    o.amount || '—', o.nav || '—', o.folio || '—',
                    o.err ? `<span class="err">${o.err}</span>` : '<span class="pos">OK</span>'
                ])
            ) : '') +
            `<br><h3>Import funds from Excel / CSV</h3><p class="muted">Columns: <b>Distributor, Folio No, Portfolio ID, Scheme Code, Scheme Name, AMC Name, Plan, Option, Category</b></p>
  <div class="row"><button onclick="templateFunds()">⬇ Download template</button><label class="btn p">Choose file<input type="file" id="impFunds" accept=".xlsx,.xls,.csv" hidden></label></div>`;
    }
};

function render() {
    if (ensureDistributorCatalog()) save();

    const pfs = [...new Set(S.funds.map(f => f.portfolio))];
    const dists = [...new Set(
        S.distributors.filter(d => d.showInSelector)
            .map(d => String(d.name || '').trim())
            .filter(Boolean)
    )];
    const cur = PF();
    const curDist = DIST();

    $('#pf').innerHTML = '<option value="">All Portfolios</option>' +
        m(pfs, p => `<option${p === cur ? ' selected' : ''}>${esc(p)}</option>`);

    $('#dist').innerHTML = '<option value="">Dist</option>' +
        m(dists, d => `<option${d === curDist ? ' selected' : ''}>${esc(d)}</option>`);

    // Header: only Dashboard, Holdings, Transactions
    $('#tabs').innerHTML = m(
        HEADER_TABS,
        ([k, l]) => `<a href="#${k}" class="${k === tab ? 'on' : ''}">${l}</a>`
    );

    // Drawer: tabs not shown in the header.
    const drawerNav = document.getElementById('drawer-tabs');
    if (drawerNav) {
        drawerNav.innerHTML = m(
            DRAWER_TABS,
            ([k, l]) => `<a href="#${k}" class="${k === tab ? 'on' : ''}">${l}</a>`
        );
        drawerNav.querySelectorAll('a').forEach(a => {
            a.addEventListener('click', () => { if (typeof closeDrawer === 'function') closeDrawer(); });
        });
    }

    $('#view').innerHTML = S.funds.length || tab === 'imp' || tab === 'dist'
        ? V[tab]()
        : '<div class="empty"><h2>No data yet</h2><p>Click <b>Load workbook</b> and pick your Main_Mutual_Fund_Portfolio_Manager.xlsx</p></div>';

    const f = $('#impf');
    if (f) f.onchange = e => e.target.files[0] && parseImp(e.target.files[0]);

    const f2 = $('#impFunds');
    if (f2) f2.onchange = e => e.target.files[0] && parseImpFunds(e.target.files[0]);
}

$('#pf').onchange = render;
$('#dist').onchange = render;
$('#bNav').onclick = refreshNav;
$('#bRun').onclick = () => runDue(true);
$('#bExp').onclick = exportWb;
$('#wb').onchange = e => e.target.files[0] && loadWb(e.target.files[0]);

onhashchange = () => {
    tab = TABS.some(t => t[0] === location.hash.slice(1))
        ? location.hash.slice(1)
        : 'dash';
    render();
};

tab = TABS.some(t => t[0] === location.hash.slice(1))
    ? location.hash.slice(1)
    : 'dash';



/* ---------- SUPABASE CLOUD DATABASE ---------- */

const sipId = s =>
    [s.folio, s.code, s.type, s.day]
        .map(v => String(v ?? '').replaceAll('|', '_'))
        .join('|');

function queueRemoteSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncAllToSupabase, 700);
}

function asNumber(v, fallback = 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
}

async function loadRemoteData() {
    const [fr, tr, sr, nr] = await Promise.all([
        sb.from('mutual_funds').select('*'),
        sb.from('mf_transactions').select('*'),
        sb.from('mf_sip_schedules').select('*'),
        sb.from('mf_nav_data').select('*')
    ]);

    for (const r of [fr, tr, sr, nr]) {
        if (r.error) throw r.error;
    }

    const funds = fr.data || [];
    const txns = tr.data || [];
    const sips = sr.data || [];
    const navs = nr.data || [];

    // If the cloud is empty but this browser already has data,
    // preserve and upload the browser data.
    if (!funds.length && !txns.length && (S.funds.length || S.txns.length)) {
        remoteReady = true;
        await syncAllToSupabase(true);
        return;
    }

    if (funds.length || txns.length || sips.length || navs.length) {
        S.funds = funds.map(f => ({
            distributor: f.distributor || '',
            folio: fs(f.folio_no),
            portfolio: fs(f.portfolio_id),
            code: +f.scheme_code,
            name: f.scheme_name || '',
            amc: f.amc_name || '',
            plan: f.plan || '',
            option: f.option || '',
            category: f.category || ''
        }));

        S.txns = txns.map(t => {
            const type = typ(t.transaction_type) ||
                t.transaction_type || 'Lumpsum';

            const out = OUT.includes(type);
            const amount = Math.abs(asNumber(t.amount)) * (out ? -1 : 1);
            const units = Math.abs(asNumber(t.units)) * (out ? -1 : 1);

            return {
                id: String(t.transaction_id),
                date: toISO(t.transaction_date) ||
                    String(t.transaction_date).slice(0, 10),
                code: +t.scheme_code,
                name: t.scheme_name || '',
                amc: t.amc || '',
                type,
                amount,
                nav: asNumber(t.nav),
                units,
                folio: fs(t.folio_no),
                status: t.status || 'Completed'
            };
        });

        S.sips = sips.map(x => ({
            code: +x.scheme_code,
            name: x.scheme_name || '',
            amc: x.amc || '',
            type: x.schedule_type || 'SIP',
            day: +x.schedule_day,
            amount: Math.abs(asNumber(x.amount)),
            folio: fs(x.folio_no),
            active: x.active !== false
        }));

        S.navs = {};

        navs.forEach(n => {
            S.navs[+n.scheme_code] = {
                latest: asNumber(n.latest_nav),
                prev: asNumber(n.previous_nav),
                date: n.nav_date || ''
            };
        });

        S.ran = S.ran || {};
        localStorage.setItem(K, JSON.stringify(S));
    }

    remoteReady = true;
    render();
}

// Deduplicate an array of rows by a composite key to prevent
// "ON CONFLICT DO UPDATE command cannot affect row a second time".
function dedup(rows, ...keys) {
    const seen = new Map();
    for (const row of rows) {
        const k = keys.map(k => String(row[k] ?? '')).join('|');
        seen.set(k, row);          // last write wins
    }
    return [...seen.values()];
}

async function syncAllToSupabase(force = false) {
    if (!remoteReady && !force) return;

    if (syncing) {
        syncAgain = true;
        return;
    }

    syncing = true;

    try {
        if (S.funds.length) {
            const rows = dedup(
                S.funds.map(f => ({
                    distributor: f.distributor || '',
                    folio_no: fs(f.folio),
                    portfolio_id: fs(f.portfolio),
                    scheme_code: +f.code,
                    scheme_name: f.name || '',
                    amc_name: f.amc || '',
                    plan: f.plan || '',
                    option: f.option || '',
                    category: f.category || ''
                })),
                'folio_no', 'scheme_code'
            );

            const { error } = await sb
                .from('mutual_funds')
                .upsert(rows, { onConflict: 'folio_no,scheme_code' });

            if (error) throw error;
        }

        if (S.txns.length) {
            const rows = dedup(
                S.txns.map(t => ({
                    transaction_id: String(t.id),
                    transaction_date: t.date,
                    scheme_code: +t.code,
                    scheme_name: t.name || '',
                    amc: t.amc || '',
                    transaction_type: t.type,
                    amount: Math.abs(asNumber(t.amount)),
                    nav: asNumber(t.nav),
                    units: Math.abs(asNumber(t.units)),
                    folio_no: fs(t.folio),
                    status: t.status || 'Completed'
                })),
                'transaction_id'
            );

            const { error } = await sb
                .from('mf_transactions')
                .upsert(rows, { onConflict: 'transaction_id' });

            if (error) throw error;
        }

        if (S.sips.length) {
            const rows = dedup(
                S.sips.map(x => ({
                    schedule_id: sipId(x),
                    scheme_code: +x.code,
                    scheme_name: x.name || '',
                    amc: x.amc || '',
                    schedule_type: x.type,
                    schedule_day: +x.day,
                    amount: Math.abs(asNumber(x.amount)),
                    folio_no: fs(x.folio),
                    active: !!x.active
                })),
                'schedule_id'
            );

            const { error } = await sb
                .from('mf_sip_schedules')
                .upsert(rows, { onConflict: 'schedule_id' });

            if (error) throw error;
        }

        const navRows = dedup(
            Object.entries(S.navs || {}).map(([code, n]) => ({
                scheme_code: +code,
                latest_nav: asNumber(n.latest),
                previous_nav: asNumber(n.prev),
                nav_date: n.date || null,
                updated_at: new Date().toISOString()
            })),
            'scheme_code'
        );

        if (navRows.length) {
            const { error } = await sb
                .from('mf_nav_data')
                .upsert(navRows, { onConflict: 'scheme_code' });

            if (error) throw error;
        }

    } catch (e) {
        console.error('Supabase sync failed:', e.message || e);

        if (!force) {
            toast('Cloud sync failed: ' +
                (e.message || 'check Supabase tables / policies'));
        }

    } finally {
        syncing = false;

        if (syncAgain) {
            syncAgain = false;
            queueRemoteSync();
        }
    }
}

async function startApp() {
    render();

    try {
        await loadRemoteData();
        toast('Connected to Supabase');
    } catch (e) {
        console.error('Supabase connection/load failed:', e.message || e);
        toast('Supabase connection failed; using browser data');
    }

    if (S.funds.length) {
        if (S.navAt !== today()) await refreshNav();
        await runDue();
        await verifyTxNavs();   // daily NAV accuracy check for all transactions
    }
}

startApp();
