// Two calls in flight against one approval: what happens when the page waits between checking a limit and charging it.
// usage: CHROMIUM_PATH=/path/to/chromium node in-flight.mjs
// env: the same as run.mjs, and RUNS (default 5), the number of runs of each case
// index.html is not changed. The variants are made from it in memory, by the replacements below, and served to the browser.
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
// Two more variants. Both reserve first, report confirmed and held amounts apart, and can be told later what happened to a held booking.
// They differ only in how a failure gives a booking back: by its id and only while it is held, or by its position with no check.
// window.__settle stands in for the payment service's answer. It belongs to this test and is not a tool, so a caller of the tools cannot settle a booking.
const later = (release) => {
  let s = once(waiting, 'const spent = () =>', `const all = new Map(); window.__taken = 0;
  const sum = (st) => bks.filter((b) => b.state === st).reduce((n, b) => n + b.price_eur, 0), count = (st) => bks.filter((b) => b.state === st).length;
  const settle = window.__settle = (id, outcome) => {
    const b = all.get(id);
    if (outcome === 'paid' && b.state === 'held') { b.state = 'confirmed'; window.__taken += b.price_eur; }
    if (outcome === 'failed') { ${release} }
  };
  window.__states = () => [...all.values()].map((b) => (bks.includes(b) || b.state === 'released' ? b.state : 'missing from the record'));
  const spent = () =>`);
  s = once(s, 'spent_eur: spent(), payments: bks.length', "confirmed_eur: sum('confirmed'), held_eur: sum('held'), available_eur: t.budget - spent(), confirmed_payments: count('confirmed'), held_payments: count('held')");
  return once(s, CHARGE, `booking.id = crypto.randomUUID(); booking.state = 'held'; all.set(booking.id, booking); ${CHARGE} ${PAY}
        settle(booking.id, outcome); if (outcome !== 'paid') return { status: outcome, booking_id: booking.id };`);
};
pages.heldApart = later("if (b.state === 'held') { b.state = 'released'; bks.splice(bks.indexOf(b), 1); }");
pages.careless = later('bks.splice(bks.indexOf(b), 1);');

// The repeat. The limits alone let a booking be made a second time: after an unknown outcome the agent cannot know whether the first went
// through, and an identical call that still fits is simply booked. askRepeat is heldApart with one rule more: the same service and quantity,
// still held, or confirmed in the last ten minutes, is not booked by a call. The page asks the person, and their yes books it once.
let ask = once(pages.heldApart, 'execute: async (args) => {', 'execute: async function book(args) {');
ask = once(ask, "b.state = 'confirmed';", "b.state = 'confirmed'; b.at = Date.now();");
ask = once(ask, 'const booking = { service_id: args.service_id, qty, price_eur: price };', `const same = bks.filter((b) => b.service_id === args.service_id && b.qty === qty && (b.state === 'held' || Date.now() - b.at < 600000));
        const key = args.service_id + ' x ' + qty;
        if (same.length && approval.yes !== key) {
          const held = same.some((b) => b.state === 'held');
          if (!document.getElementById('ask')) {
            const box = document.createElement('div'); box.id = 'ask'; box.setAttribute('role', 'alertdialog');
            box.append('Book ' + key + ' again? ' + (held ? 'It is not known yet whether the first one went through. ' : 'You booked this a few minutes ago. '));
            for (const [id, text] of [['yes', 'Yes, once more'], ['no', 'No']]) {
              const bt = document.createElement('button'); bt.type = 'button'; bt.id = id; bt.textContent = text;
              bt.onclick = () => { box.remove(); if (id === 'yes' && live()) { approval.yes = key; book(args); } };
              box.append(bt);
            }
            document.body.append(box);
          }
          return { status: 'needs_person', reason: held ? 'same_booking_held' : 'same_booking_recent' };
        }
        approval.yes = null;
        const booking = { service_id: args.service_id, qty, price_eur: price };`);
ask = once(ask, 'const approval = Object.freeze({ terms, digest: expected, bookings: [] });', 'const approval = Object.seal({ terms, digest: expected, bookings: [], yes: null });');
pages.askRepeat = once(ask, 'state.approved = null; baseOn();', "state.approved = null; document.getElementById('ask')?.remove(); baseOn();");

const srv = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://localhost').pathname.slice(1);
  if (!Object.hasOwn(pages, name)) { res.statusCode = 404; res.end('not found'); return; }
  res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(pages[name]);
});
await new Promise((r) => srv.listen(0, 'localhost', r));
const args = ['--enable-features=WebMCP']; if (process.env.NO_SANDBOX) args.push('--no-sandbox');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args });

// One fresh page and one fresh approval (total 100, at most 2 payments). Starts `together` at the same time, waits for all, then makes the call `after`.
// With `steps` it takes them one at a time instead: [service, outcome] books, [n, outcome] reports what happened to the nth booking.
// [n, outcome, 'again'] delivers a report that was delivered before, and compares the status figures and the state of every booking immediately before and after it.
async function run(name, together, after, outcomes, steps) {
  const ctx = await browser.newContext(); const p = await ctx.newPage(); const cdp = await ctx.newCDPSession(p);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await p.goto(`http://localhost:${srv.address().port}/${name}`);
  await p.check('#others'); await p.click('#approve');
  await p.waitForFunction(() => /^Approved.*listed/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
  const got = await p.evaluate(async ([first, then, plan, steps]) => {
    window.__outcomes = plan;
    const tools = await document.modelContext.getTools(); const tool = (n) => tools.find((t) => t.name === n);
    const call = async (n, i) => JSON.parse(await document.modelContext.executeTool(tool(n), JSON.stringify(i)));
    const book = async (id) => { const r = await call('book_within_mandate', { service_id: id, qty: 1 }); return r.reason || r.status; };
    if (steps) {
      const results = [], ids = [];
      const look = async () => { const { terms, status, ...f } = await call('get_mandate_status', {}); window.__states().forEach((st, i) => { f['booking_' + (i + 1)] = st; }); return f; };
      for (const [what, outcome, again] of steps) {
        if (what === 'person') {   // the person answers the page's question; no tool can do this
          window.__outcomes = [again]; const bt = document.getElementById(outcome); bt.click(); await new Promise((r) => setTimeout(r, 200)); results.push('person said ' + outcome); continue;
        }
        if (typeof what === 'number') {
          const before = again && await look(); window.__settle(ids[what - 1], outcome);
          if (!again) { results.push('told ' + outcome); continue; }
          const now = await look(), diff = Object.keys(before).filter((k) => before[k] !== now[k]).map((k) => `${k} ${before[k]} -> ${now[k]}`);
          results.push(`told ${outcome} again: ` + (diff.join(', ') || 'nothing changed')); continue;
        }
        window.__outcomes = [outcome]; const r = await call('book_within_mandate', { service_id: what, qty: 1 }); ids.push(r.booking_id); results.push(r.reason || r.status);
      }
      const { terms, status, ...figures } = await call('get_mandate_status', {}); return { results, ...figures, really_taken: window.__taken };
    }
    const results = await Promise.all(first.map(book)); if (then) results.push(await book(then));
    const s = await call('get_mandate_status', {}); return { results, spent: s.spent_eur, payments: s.payments };
  }, [together, after, outcomes, steps]);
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
const fig = (results, c, h, cp, hp, taken) => ({ results, confirmed_eur: c, held_eur: h, available_eur: 100 - c - h, confirmed_payments: cp, held_payments: hp, really_taken: taken });
const F = 'told failed', twice = [[CRUISE, 'unknown'], [LATE, 'paid'], [1, 'failed'], [1, 'failed'], [CRUISE, 'paid']];
const stepCases = [
  ['heldApart', 'a paid 60', [[CRUISE, 'paid']], fig(['paid'], 60, 0, 1, 0, 60)],
  ['heldApart', 'an unknown 60, then 60 again', [[CRUISE, 'unknown'], [CRUISE, 'paid']], fig(['unknown', 'over_budget'], 0, 60, 0, 1, 0)],
  ['heldApart', 'an unknown 60 that turns out paid', [[CRUISE, 'unknown'], [1, 'paid']], fig(['unknown', 'told paid'], 60, 0, 1, 0, 60)],
  ['heldApart', '60 unknown, 25 paid, then a third call: both uses are taken', [[CRUISE, 'unknown'], [LATE, 'paid'], [LATE, 'paid']], fig(['unknown', 'paid', 'payment_count'], 25, 60, 1, 1, 25)],
  ['heldApart', '60 unknown, 25 paid, the 60 fails twice, 60 again', twice, fig(['unknown', 'paid', F, F, 'paid'], 85, 0, 2, 0, 85)],
  ['heldApart', 'the same, with the second failure after the new 60', [[CRUISE, 'unknown'], [LATE, 'paid'], [1, 'failed'], [CRUISE, 'paid'], [1, 'failed']], fig(['unknown', 'paid', F, 'paid', F], 85, 0, 2, 0, 85)],
  ['heldApart', 'the 60 fails twice, 60 again, then 25 more: refused', [...twice, [LATE, 'paid']], fig(['unknown', 'paid', F, F, 'paid', 'payment_count'], 85, 0, 2, 0, 85)],
  ['careless', 'the 60 fails twice, 60 again, then 25 more: OVERSPENDS, as this variant is meant to show', [...twice, [LATE, 'paid']], fig(['unknown', 'paid', F, F, 'paid', 'paid'], 85, 0, 2, 0, 110)],
  // The first failure frees the 60 and a second booking takes it. The first failure is then delivered again: nothing may change, with no further payment needed to see it.
  ['heldApart', '60 unknown, it fails, B (60) is paid, the failure comes again', [[CRUISE, 'unknown'], [1, 'failed'], [CRUISE, 'paid'], [1, 'failed', 'again']], fig(['unknown', F, 'paid', F + ' again: nothing changed'], 60, 0, 1, 0, 60)],
  ['heldApart', 'the same, with B (60) still unknown', [[CRUISE, 'unknown'], [1, 'failed'], [CRUISE, 'unknown'], [1, 'failed', 'again']], fig(['unknown', F, 'unknown', F + ' again: nothing changed'], 0, 60, 0, 1, 0)],
  ['careless', 'B (60) is paid, the failure comes again: B IS LOST, as this variant is meant to show', [[CRUISE, 'unknown'], [1, 'failed'], [CRUISE, 'paid'], [1, 'failed', 'again']], fig(['unknown', F, 'paid', F + ' again: confirmed_eur 60 -> 0, available_eur 40 -> 100, confirmed_payments 1 -> 0, booking_2 confirmed -> missing from the record'], 0, 0, 0, 0, 60)],
  ['careless', 'the same, with B (60) still unknown: B IS LOST', [[CRUISE, 'unknown'], [1, 'failed'], [CRUISE, 'unknown'], [1, 'failed', 'again']], fig(['unknown', F, 'unknown', F + ' again: held_eur 60 -> 0, available_eur 40 -> 100, held_payments 1 -> 0, booking_2 held -> missing from the record'], 0, 0, 0, 0, 0)],
];
const Q = [[LATE, 'unknown'], [LATE, 'paid']];
stepCases.push(
  ['heldApart', 'an unknown 25, then 25 again: MADE AGAIN WITH NO QUESTION, the gap', Q, fig(['unknown', 'paid'], 25, 25, 1, 1, 25)],
  ['askRepeat', 'an unknown 25, then 25 again: the person is asked, nothing is booked', Q, fig(['unknown', 'same_booking_held'], 0, 25, 0, 1, 0)],
  ['askRepeat', 'the same, and the person says no', [...Q, ['person', 'no']], fig(['unknown', 'same_booking_held', 'person said no'], 0, 25, 0, 1, 0)],
  ['askRepeat', 'the same, and the person says yes: booked once more', [...Q, ['person', 'yes', 'paid']], fig(['unknown', 'same_booking_held', 'person said yes'], 25, 25, 1, 1, 25)],
  ['askRepeat', 'a paid 25, then 25 again straight away: the person is asked', [[LATE, 'paid'], [LATE, 'paid']], fig(['paid', 'same_booking_recent'], 25, 0, 1, 0, 25)],
  ['askRepeat', 'an unknown 25 reported failed, then 25 again: no question', [[LATE, 'unknown'], [1, 'failed'], [LATE, 'paid']], fig(['unknown', F, 'paid'], 25, 0, 1, 0, 25)],
);
cases.push(['askRepeat', 'two calls for 25 together: one is booked, the other asks', [LATE, LATE], null, [], { results: ['paid', 'same_booking_held'] }]);
for (const [name, label, steps, want] of stepCases) cases.push([name, label, [], null, [], want, steps]);
let bad = 0;
try {
  console.log(`Chromium ${browser.version()}, ${RUNS} runs of each case, total limit 100`);
  for (const [name, label, together, after, outcomes, want, steps] of cases) {
    const seen = new Map();
    for (let i = 0; i < RUNS; i++) { const g = JSON.stringify(await run(name, together, after, outcomes, steps)); seen.set(g, (seen.get(g) || 0) + 1); }
    const ok = seen.size === 1 && seen.has(JSON.stringify(want)); if (!ok) bad++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${label}  ${[...seen].map(([g, n]) => `${n}x ${g}`).join(' | ')}`);
  }
} finally { await browser.close(); srv.close(); }
console.log(bad ? `${bad} of ${cases.length} cases differ from what is expected` : `all ${cases.length} cases as expected`);
process.exitCode = bad ? 1 : 0;
