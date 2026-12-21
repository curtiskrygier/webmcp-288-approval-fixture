// Drives the fixture in Chromium with WebMCP enabled and a CDP virtual authenticator, then prints what the registry did.
// usage: CHROMIUM_PATH=/path/to/chromium node run.mjs
// env: CHROMIUM_PATH (required), PLAYWRIGHT_DIR (a node_modules directory, if playwright-core is not installed here), NO_SANDBOX=1 (only if your Chromium needs it)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { start } from './serve.mjs';

if (!process.env.CHROMIUM_PATH) { console.error('Set CHROMIUM_PATH to a Chromium 153 binary (tested on 153.0.8010.47). playwright-core does not ship a browser.'); process.exit(2); }
let pw;
try { pw = await import('playwright-core'); }
catch {
  if (!process.env.PLAYWRIGHT_DIR) { console.error('playwright-core is not installed. Run npm install, or set PLAYWRIGHT_DIR to a node_modules directory that has it.'); process.exit(2); }
  pw = createRequire(path.resolve(process.env.PLAYWRIGHT_DIR) + '/')('playwright-core');
}
const chromium = pw.chromium || (pw.default && pw.default.chromium);

const { srv, url } = await start();
const args = ['--enable-features=WebMCP']; if (process.env.NO_SANDBOX) args.push('--no-sandbox');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args });
const version = browser.version();
const checks = []; const observed = {};
const expect = (name, ok, got) => { checks.push({ name, ok: !!ok, got }); };
const sha = (s) => crypto.createHash('sha256').update(s).digest('base64url');   // independent of the page's own encoder

const names = (p) => p.evaluate(async () => (await document.modelContext.getTools()).map((t) => t.name));
const same = (a, b) => JSON.stringify(a.slice().sort()) === JSON.stringify(b.slice().sort());
const LIST = ['list_services'];
async function open() {
  const ctx = await browser.newContext(); const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await page.goto(url);
  // Wrap the real assertion call once. It records the challenge the authenticator actually signed, read back from the returned client data.
  await page.evaluate(() => {
    const real = navigator.credentials.get.bind(navigator.credentials); window.__challenges = [];
    window.__origGet = async (o) => { const res = await real(o); try { window.__challenges.push(JSON.parse(new TextDecoder().decode(res.response.clientDataJSON)).challenge); } catch { /* not a normal assertion */ } return res; };
    navigator.credentials.get = window.__origGet;
  });
  return { ctx, page };
}
const challengeCount = (page) => page.evaluate(() => window.__challenges.length);
const cardstate = (page) => page.textContent('#cardstate');
const signed = (page) => page.evaluate(() => window.__challenges[window.__challenges.length - 1]);
const status = (page) => page.textContent('#status');
const approved = (page) => page.waitForFunction(() => /^Approved/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));
const call = (page, name, input) => page.evaluate(async ([n, i]) => {
  const t = (await document.modelContext.getTools()).find((x) => x.name === n);
  try { const r = await document.modelContext.executeTool(t, JSON.stringify(i)); try { return JSON.parse(r); } catch { return r; } }
  catch (e) { return { thrown: e && e.name }; }
}, [name, input]);
// Approve once and Stop, so the page has made its throwaway passkey. Later Approve clicks then go straight to the assertion step.
async function warm(page) { await page.click('#approve'); await approved(page); await page.click('#stop'); }

// Holds each passkey assertion until it is released, in order, so a click or a tick can land while a ceremony is pending.
// after:false holds before the browser is asked; after:true lets the browser answer first and holds the answer.
const hold = (page, { after = false } = {}) => page.evaluate((afterMode) => {
  if (!window.__origGet) window.__origGet = navigator.credentials.get.bind(navigator.credentials);   // wrap once, even if hold() is called again
  window.__calls = [];
  const wait = () => new Promise((r) => window.__calls.push(r));
  navigator.credentials.get = async (o) => { if (afterMode) { const res = await window.__origGet(o); await wait(); return res; } await wait(); return window.__origGet(o); };
}, after);
// Same idea for the one-off passkey creation, so a click or a Stop can land during it.
const holdCreate = (page) => page.evaluate(() => {
  const real = navigator.credentials.create.bind(navigator.credentials); window.__creates = [];
  navigator.credentials.create = async (o) => { await new Promise((r) => window.__creates.push(r)); return real(o); };
});
const releaseCreates = (page) => page.evaluate(() => { while (window.__creates.length) window.__creates.shift()(); });
const releaseNext = (page) => page.evaluate(() => { const r = window.__calls.shift(); if (r) r(); return !!r; });
const releaseAll = async (page) => { while (await releaseNext(page)) { /* one at a time, in order */ } };

async function scenario(label, fn) {
  try { await fn(); } catch (e) { expect(label + ' ran to the end', false, String(e && e.message).slice(0, 300)); }
}

try {
  await scenario('A', async () => {      // box unticked: the approval runs and no approval tool is registered
    const { ctx, page } = await open();
    const listed = await call(page, 'list_services', {});
    expect('A0 before approval the page registers its ordinary tool, and it runs', same(await names(page), LIST) && listed && listed.services && listed.services.length === 3, { tools: await names(page), listed });
    await page.click('#approve'); await approved(page);
    const during = await names(page);
    expect('A1 unticked: getTools() is empty while the approval runs', during.length === 0, during);
    { const card = await page.textContent('#card'); expect('A1b unticked: the card says no, and the challenge the authenticator signed is that card\'s digest', /may book inside these limits: no/.test(card) && (await signed(page)) === sha(card), { signed: await signed(page), expected: sha(card) }); }
    expect('A1c once approved the card is labelled approved', /^Approved/.test(await cardstate(page)), await cardstate(page));
    await page.evaluate(() => { const b = document.getElementById('others'); b.checked = true; b.dispatchEvent(new Event('change', { bubbles: true })); });
    await settle(150);
    const afterTick = await names(page);
    expect('A2 unticked: a scripted tick after approval registers nothing', afterTick.length === 0, afterTick);
    await page.click('#stop');
    expect('A3 after Stop the page\'s ordinary tool returns, and the card is labelled stopped', same(await names(page), LIST) && /^Stopped/.test(await cardstate(page)), { tools: await names(page), cardstate: await cardstate(page) });
    await ctx.close();
  });
  await scenario('C', async () => {      // ticking the box while the passkey step is pending changes nothing
    const { ctx, page } = await open();
    await warm(page); await hold(page);             // the next assertion waits
    await page.click('#approve'); await settle();
    await page.check('#others');                    // ticked after the click, before the ceremony finishes
    await releaseAll(page); await approved(page);
    const card = await page.textContent('#card');
    expect('C1 a tick during the passkey step is not part of the approval (the signed challenge is the digest of the card that says no)', /: no$/.test(card) && (await signed(page)) === sha(card), { card: card.split('\n').pop(), signed: await signed(page), expected: sha(card) });
    expect('C2 and it registers nothing', (await names(page)).length === 0, await names(page));
    await ctx.close();
  });
  await scenario('D', async () => {      // Stop during the passkey step cancels it; a double click makes one approval
    const { ctx, page } = await open();
    await warm(page); await hold(page);
    const c0 = await challengeCount(page);
    await page.click('#approve'); await settle();
    await page.click('#stop'); await releaseAll(page); await settle(800);
    expect('D1 Stop during the passkey step: nothing is approved, and the browser was asked for no assertion after Stop', /^Stopped/.test(await status(page)) && same(await names(page), LIST) && (await challengeCount(page)) === c0 && /^Stopped/.test(await cardstate(page)), { status: await status(page), tools: await names(page), assertionsAfterStop: (await challengeCount(page)) - c0, cardstate: await cardstate(page) });
    const linesBefore = ((await page.textContent('#log')).match(/^approved;/gm) || []).length;   // the warm-up approval is already in the log
    await page.check('#others'); await hold(page);
    await page.click('#approve'); await settle();
    await page.uncheck('#others'); await page.click('#approve');   // a second click while the first is pending
    await settle();
    const pendingCalls = await page.evaluate(() => window.__calls.length);
    expect('D2a a second click while one is pending starts no second passkey step', pendingCalls === 1, pendingCalls);
    await releaseNext(page); await approved(page);   // the first click's ceremony finishes first
    await releaseNext(page); await settle(800);       // a second ceremony, if the page started one, finishes after it
    const during = await names(page);
    const approvedLines = ((await page.textContent('#log')).match(/^approved;/gm) || []).length - linesBefore;
    expect('D2 a double click is one approval, and it keeps the terms of the first click', same(during, ['book_within_mandate', 'get_mandate_status', 'list_services']) && approvedLines === 1, { tools: during, approvedLines });
    await page.click('#stop');
    expect('D3 Stop removes every approval tool', same(await names(page), LIST), await names(page));
    await ctx.close();
  });
  await scenario('F', async () => {      // Stop pressed after the browser has answered but before the page has used the answer
    const { ctx, page } = await open();
    await warm(page); await hold(page, { after: true });
    await page.click('#approve');
    await page.waitForFunction(() => window.__calls && window.__calls.length === 1, null, { timeout: 15000 });   // the browser has answered; the answer is held
    await page.click('#stop'); await releaseAll(page); await settle(800);
    expect('F1 Stop after the browser answered but before the page used it: nothing is approved', /^Stopped/.test(await status(page)) && same(await names(page), LIST), { status: await status(page), tools: await names(page) });
    await ctx.close();
  });
  await scenario('H', async () => {      // the very first Approve, while the throwaway passkey is still being created
    const { ctx, page } = await open();
    await holdCreate(page);
    await page.click('#approve'); await settle();
    await page.click('#approve'); await settle();   // a second click during the creation step
    const pending = await page.evaluate(() => window.__creates.length);
    expect('H1 a second click during the first passkey creation starts nothing new', pending === 1, pending);
    await page.click('#stop'); await releaseCreates(page); await settle(800);
    expect('H2 Stop during the first passkey creation: nothing is approved and no assertion is requested', /^Stopped/.test(await status(page)) && same(await names(page), LIST) && (await challengeCount(page)) === 0, { status: await status(page), tools: await names(page), assertions: await challengeCount(page) });
    await ctx.close();
  });
  await scenario('E', async () => {      // a challenge that is not the card's digest is not approved
    const { ctx, page } = await open();
    await warm(page);
    await page.evaluate(() => { const orig = window.__origGet; navigator.credentials.get = (o) => { o.publicKey.challenge = new Uint8Array(32); return orig(o); }; });
    await page.check('#others'); await page.click('#approve');
    await page.waitForFunction(() => /^Client data does not match/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
    expect('E1 a challenge that is not the digest of the card is refused, no approval tool appears, and the card is labelled not approved', same(await names(page), LIST) && /^Not approved/.test(await cardstate(page)), { tools: await names(page), cardstate: await cardstate(page) });
    await ctx.close();
  });
  await scenario('G', async () => {      // client data with the wrong type or the wrong origin is not approved, even with the right challenge
    for (const kind of ['type', 'origin']) {
      const { ctx, page } = await open();
      await warm(page);
      await page.evaluate((k) => {
        const orig = window.__origGet;
        navigator.credentials.get = async (o) => { const res = await orig(o); const cd = JSON.parse(new TextDecoder().decode(res.response.clientDataJSON)); if (k === 'type') cd.type = 'webauthn.create'; else cd.origin = 'http://localhost:1'; return { response: { clientDataJSON: new TextEncoder().encode(JSON.stringify(cd)).buffer } }; };
      }, kind);
      await page.check('#others'); await page.click('#approve');
      await page.waitForFunction(() => /^Client data does not match/.test(document.getElementById('status').textContent), null, { timeout: 15000 });
      expect((kind === 'type' ? 'G1' : 'G2') + ' wrong client-data ' + kind + ' is not approved, no approval tool appears, and the card is labelled not approved', same(await names(page), LIST) && /^Not approved/.test(await cardstate(page)), { tools: await names(page), cardstate: await cardstate(page) });
      await ctx.close();
    }
  });
  await scenario('B', async () => {      // box ticked: three tools, a booking at the page's own price, refusals, Stop, a stale handle
    const { ctx, page } = await open();
    await page.check('#others'); await page.click('#approve'); await approved(page);
    const during = await names(page);
    expect('B1 ticked: three tools are registered', same(during, ['book_within_mandate', 'get_mandate_status', 'list_services']), during);
    const card = await page.textContent('#card');
    expect('B2 the card the passkey committed to says yes', /may book inside these limits: yes/.test(card), card.split('\n').pop());
    const logged = await page.textContent('#log');
    expect('B2b the challenge the authenticator signed, and the digest the page logged, are the SHA-256 of that card text, computed here', (await signed(page)) === sha(card) && logged.includes('commits to ' + sha(card)), { expected: sha(card), signed: await signed(page), logged: logged.trim().split('\n').pop() });
    await page.evaluate(async () => { window.__held = await document.modelContext.getTools(); });
    const paid = await call(page, 'book_within_mandate', { service_id: 'river_cruise', qty: 1, price_eur: 1 });
    expect('B3 a booking through executeTool is paid at the page\'s own price (a caller price of 1 is ignored)', paid && paid.status === 'paid' && paid.price_eur === 60, paid);
    const st1 = await call(page, 'get_mandate_status', {});
    expect('B3b get_mandate_status reports the spend and the count after a paid booking', st1 && st1.status === 'open' && st1.spent_eur === 60 && st1.payments === 1, st1);
    const off = await call(page, 'book_within_mandate', { service_id: 'spa_duo', qty: 1 });
    expect('B4 a service not on the list is refused', off && off.status === 'refused' && off.reason === 'service_not_allowed', off);
    const cap = await call(page, 'book_within_mandate', { service_id: 'river_cruise', qty: 2 });
    expect('B4b a booking over the per-booking cap is refused and names the limit', cap && cap.status === 'refused' && cap.reason === 'over_booking_cap' && cap.cap_eur === 80 && cap.price_eur === 120, cap);
    const bads = []; for (const qty of [5, 0, 1.5]) bads.push(await call(page, 'book_within_mandate', { service_id: 'river_cruise', qty }));
    expect('B4c a quantity outside 1 to 3, or not a whole number, is refused by the page and books nothing', bads.every((b) => b && b.status === 'refused' && b.reason === 'bad_quantity') && await page.evaluate(() => window.__fixture.bookingCount()) === 1, bads);
    const over = await call(page, 'book_within_mandate', { service_id: 'river_cruise', qty: 1 });
    expect('B5 a booking past the total is refused and names the limit', over && over.status === 'refused' && over.reason === 'over_budget' && over.remaining_eur === 40, over);
    const second = await call(page, 'book_within_mandate', { service_id: 'late_checkout', qty: 1 });
    const third = await call(page, 'book_within_mandate', { service_id: 'late_checkout', qty: 1 });
    expect('B5b a booking past the payment count is refused and names the reason', second && second.status === 'paid' && third && third.status === 'refused' && third.reason === 'payment_count', { second, third });
    await page.click('#stop');
    expect('B6 after Stop the approval tools are gone', same(await names(page), LIST), await names(page));
    const stale = await page.evaluate(async () => {
      const t = window.__held.find((x) => x.name === 'book_within_mandate');
      if (!t) return { rejected: false, missing: true };
      try { const r = await document.modelContext.executeTool(t, JSON.stringify({ service_id: 'late_checkout', qty: 1 })); return { rejected: false, value: String(r).slice(0, 200) }; }
      catch (e) { return { rejected: true, name: e && e.name, message: String(e && e.message).slice(0, 200) }; }
    });
    const count = await page.evaluate(() => window.__fixture.bookingCount());
    expect('B7 a handle held from before Stop does not book (the browser rejects it; the page check is a second guard that is not exercised here)', stale.rejected === true && stale.name !== 'TypeError' && count === 2, { stale, bookings: count });
    observed.stale_handle_error = stale;
    await page.click('#approve'); await approved(page);
    const fresh = await call(page, 'get_mandate_status', {});
    expect('B8 a fresh approval after Stop starts from zero spend and zero payments', fresh && fresh.status === 'open' && fresh.spent_eur === 0 && fresh.payments === 0, fresh);
    const again = await call(page, 'book_within_mandate', { service_id: 'river_cruise', qty: 1 });
    const st2 = await call(page, 'get_mandate_status', {});
    expect('B8b a booking under the fresh approval is paid, and the status counts it from zero', again && again.status === 'paid' && st2 && st2.spent_eur === 60 && st2.payments === 1, { again, st2 });
    const c1 = await challengeCount(page);
    await page.uncheck('#others'); await page.click('#approve'); await settle(600);
    const stillOpen = await status(page); const st3 = await call(page, 'get_mandate_status', {});
    expect('B9 pressing Approve while an approval is open does nothing: same terms, same tools, same spend, no new assertion', /allowed/.test(stillOpen) && !/not allowed/.test(stillOpen) && same(await names(page), ['book_within_mandate', 'get_mandate_status', 'list_services']) && st3 && st3.spent_eur === 60 && st3.payments === 1 && (await challengeCount(page)) === c1, { status: stillOpen, tools: await names(page), st3, newAssertions: (await challengeCount(page)) - c1 });
    await ctx.close();
  });
} finally { await browser.close(); srv.close(); }

const failed = checks.filter((c) => !c.ok);
console.log('Chromium ' + version);
for (const c of checks) console.log((c.ok ? 'PASS ' : 'FAIL ') + c.name + '  ' + JSON.stringify(c.got));
console.log('stale-handle rejection observed: ' + JSON.stringify(observed.stale_handle_error) + ' | the spec expects NotFoundError (#323)');
fs.writeFileSync(new URL('./last-run.json', import.meta.url), JSON.stringify({ chromium: version, spec_note: 'the spec rejects a call to an unregistered tool with NotFoundError (see webmcp#323)', checks, observed }, null, 1));
process.exit(failed.length ? 1 : 0);
