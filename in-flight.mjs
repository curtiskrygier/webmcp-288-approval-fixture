// Two calls in flight against one approval: what happens when the page waits between checking a limit and charging it.
// usage: CHROMIUM_PATH=/path/to/chromium node in-flight.mjs
// env: the same as run.mjs, and RUNS (default 5), the number of runs of each case
// index.html is not changed. The two variants are made from it in memory, by the replacements below, and served to the browser.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';

if (!process.env.CHROMIUM_PATH) { console.error('Set CHROMIUM_PATH to a Chromium 153 binary (tested on 153.0.8010.47). playwright-core does not ship a browser.'); process.exit(2); }
let pw;
try { pw = await import('playwright-core'); }
catch {
  if (!process.env.PLAYWRIGHT_DIR) { console.error('playwright-core is not installed. Run npm install, or set PLAYWRIGHT_DIR to a node_modules directory that has it.'); process.exit(2); }
  pw = createRequire(path.resolve(process.env.PLAYWRIGHT_DIR) + '/')('playwright-core');
}
const chromium = pw.chromium || (pw.default && pw.default.chromium);
const RUNS = Number(process.env.RUNS || 5);
if (!Number.isInteger(RUNS) || RUNS < 1) { console.error('RUNS must be a whole number, 1 or more.'); process.exit(2); }

// Replaces text that must be there exactly once, so a later change to index.html stops this script instead of testing the wrong thing.
const once = (s, from, to) => { if (s.split(from).length !== 2) throw new Error('expected exactly once in index.html: ' + from); return s.replace(from, () => to); };
const page = fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const CHARGE = 'bks.push(booking); state.bookings.push(booking);';
const waiting = once(page, 'execute: (args) => {', 'execute: async (args) => {');
// The simulated payment takes 60 ms and answers paid, failed or unknown (a timeout: it may or may not have gone through).
const PAY = "const outcome = await new Promise((r) => setTimeout(() => r((window.__outcomes || []).shift() || 'paid'), 60));";
const pages = {
  published: page,
  chargeLate: once(waiting, CHARGE, `${PAY} if (outcome !== 'paid') return { status: outcome }; ${CHARGE}`),
  // The booking itself is the reservation: it holds the amount and one use from before the wait. Only a known failure gives them back.
  reserveFirst: once(waiting, CHARGE, `${CHARGE} ${PAY}
        if (outcome === 'failed') { bks.splice(bks.indexOf(booking), 1); state.bookings.splice(state.bookings.indexOf(booking), 1); }
        if (outcome !== 'paid') return { status: outcome };`),
};

const srv = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://localhost').pathname.slice(1);
  if (!Object.hasOwn(pages, name)) { res.statusCode = 404; res.end('not found'); return; }
  res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(pages[name]);
});
await new Promise((r) => srv.listen(0, 'localhost', r));
const args = ['--enable-features=WebMCP']; if (process.env.NO_SANDBOX) args.push('--no-sandbox');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args });

// One fresh page and one fresh approval (total 100, at most 2 payments). Starts `together` at the same time, waits for all, then makes the call `after`.
async function run(name, together, after, outcomes) {
  const ctx = await browser.newContext(); const p = await ctx.newPage(); const cdp = await ctx.newCDPSession(p);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await p.goto(`http://localhost:${srv.address().port}/${name}`);
  await p.check('#others'); await p.click('#approve');
  await p.waitForFunction(() => /^Approved.*listed/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
  const got = await p.evaluate(async ([first, then, plan]) => {
    window.__outcomes = plan;
    const tools = await document.modelContext.getTools(); const tool = (n) => tools.find((t) => t.name === n);
    const call = async (n, i) => JSON.parse(await document.modelContext.executeTool(tool(n), JSON.stringify(i)));
    const book = async (id) => { const r = await call('book_within_mandate', { service_id: id, qty: 1 }); return r.reason || r.status; };
    const results = await Promise.all(first.map(book)); if (then) results.push(await book(then));
    const s = await call('get_mandate_status', {}); return { results, spent: s.spent_eur, payments: s.payments };
  }, [together, after, outcomes]);
  await ctx.close(); return got;
}

const CRUISE = 'river_cruise', LATE = 'late_checkout';   // 60 and 25
const cases = [
  ['published', 'two calls for 60 together', [CRUISE, CRUISE], null, [], { results: ['paid', 'over_budget'], spent: 60, payments: 1 }],
  ['published', '60 and 25 together', [CRUISE, LATE], null, [], { results: ['paid', 'paid'], spent: 85, payments: 2 }],
  ['chargeLate', 'two calls for 60 together: OVERSPENDS, as this variant is meant to show', [CRUISE, CRUISE], null, [], { results: ['paid', 'paid'], spent: 120, payments: 2 }],
  ['chargeLate', '60 and 25 together', [CRUISE, LATE], null, [], { results: ['paid', 'paid'], spent: 85, payments: 2 }],
  ['reserveFirst', 'two calls for 60 together', [CRUISE, CRUISE], null, [], { results: ['paid', 'over_budget'], spent: 60, payments: 1 }],
  ['reserveFirst', '60 and 25 together', [CRUISE, LATE], null, [], { results: ['paid', 'paid'], spent: 85, payments: 2 }],
  ['reserveFirst', '60 fails, then 60 again: the reservation was given back', [CRUISE], CRUISE, ['failed'], { results: ['failed', 'paid'], spent: 60, payments: 1 }],
  ['reserveFirst', '60 with an unknown outcome, then 60 again: the reservation is kept', [CRUISE], CRUISE, ['unknown'], { results: ['unknown', 'over_budget'], spent: 60, payments: 1 }],
];
let bad = 0;
try {
  console.log(`Chromium ${browser.version()}, ${RUNS} runs of each case, total limit 100`);
  for (const [name, label, together, after, outcomes, want] of cases) {
    const seen = new Map();
    for (let i = 0; i < RUNS; i++) { const g = JSON.stringify(await run(name, together, after, outcomes)); seen.set(g, (seen.get(g) || 0) + 1); }
    const ok = seen.size === 1 && seen.has(JSON.stringify(want)); if (!ok) bad++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${label}  ${[...seen].map(([g, n]) => `${n}x ${g}`).join(' | ')}`);
  }
} finally { await browser.close(); srv.close(); }
console.log(bad ? `${bad} of ${cases.length} cases differ from what is expected` : `all ${cases.length} cases as expected`);
process.exitCode = bad ? 1 : 0;
