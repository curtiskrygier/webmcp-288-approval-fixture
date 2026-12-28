# WebMCP fixture: approval-gated tool registration

A small, self-contained page and driver for [webmachinelearning/webmcp#288](https://github.com/webmachinelearning/webmcp/issues/288). It shows one thing: a page can make its WebMCP tool registry follow the terms a person approved, and not follow the form once the approval has been given.

No money moves and there is no server. Prices come from a table in the page and bookings live in page memory.

## What it shows

1. Before any approval the page registers one ordinary read-only tool, `list_services`.
2. The limits card has a choice, off by default: let anything else in this browser that can use the page's tools book inside the limits.
3. Approving asks for a passkey. The challenge is the SHA-256 digest of the card text, which includes a line saying whether the choice is yes or no. The page checks that the challenge in the returned client data equals that digest, and that the type and origin are right.
4. Unticked: while the approval runs, `getTools()` returns no tools (the ordinary tool is withdrawn and nothing replaces it). A scripted tick of the checkbox after approval registers nothing, because registration reads the approved terms, not the form. A tick made while the passkey step is still pending is not part of the approval either.
5. Ticked: `getTools()` returns three tools (`list_services`, `get_mandate_status`, `book_within_mandate`). A booking through `executeTool()` is priced by the page (a price in the input is ignored). It is refused, with the reason named, when the service is not on the list, when it is over the per-booking cap, when it would pass the total, when the payment count is used up, or when the quantity is not a whole number from 1 to 3. Spend and payment count belong to the approval, so a fresh approval after Stop starts from zero.
6. Stop aborts the registration signal. The approval tools disappear from `getTools()` and the ordinary tool returns. Stop pressed while the passkey step is pending cancels it. A second click on Approve while one is pending does nothing.
7. A tool object held from before Stop, called after Stop, is rejected and nothing is booked. In Chromium 153 it rejects with `UnknownError` ("The operation failed for an unknown transient reason (e.g. out of memory)"). The spec rejects a call to an unregistered tool with `NotFoundError` (see #323). Chromium 153 does not, so on Chromium 153 a caller cannot tell "this tool no longer exists" from a transient resource fault.
8. A challenge that is not the digest of the card is not approved, and neither is client data with the wrong type or the wrong origin. No approval tool appears. A status line under the card marks it as pending, approved, not approved or stopped, so a card that was never approved is not left looking approved.
9. Pressing Approve while an approval is already open does nothing.

## What it does not show

- It is not a security boundary. The passkey in the run is a CDP virtual authenticator and the caller is a script, so a host with CDP access can approve. This is a mechanism against a host that cannot attach its own authenticator, not against one that can.
- The passkey prompt does not display the terms. The challenge commits to a digest of the card text. A verifier holding the public key could check a user-verified ceremony over that digest; this page does not, and it cannot show that the person read the card or that the page drew it honestly. Secure Payment Confirmation is not used.
- The page checks the challenge in the returned client data. It does not verify the assertion signature or the user-verification flag, and there is no server enforcing the limits. The limits are enforced by the page's own tool code.
- Once the choice is ticked, `execute` cannot name the caller. The approval belongs to this page, not to a named caller (the caller-identity point in #105). In the current draft a page's tools are visible to same-origin documents in the tab, to origins listed in `exposedTo`, and to the browser agent when a tool is registered with natural-language properties. None of those callers is identified to `execute`.
- No model is involved. The driver is a script calling `getTools()` and `executeTool()` directly.
- Without the tick there is no in-page booking UI: an unticked approval only withdraws `list_services`.

## Two calls in flight

`in-flight.mjs` starts two bookings at the same moment under one approval with a total of 100. It does not change `index.html`: it makes variants of the page in memory, each with a simulated 60 ms payment, and runs the same calls against them.

| Page | Two calls for 60 | 60 and 25 |
|---|---|---|
| `index.html` as published | one paid, one refused | both paid |
| Checks, waits for the payment, then charges | **both paid, 120 spent** | both paid |
| Reserves the amount and one use, then waits | one paid, one refused | both paid |

The published page is safe here only because its `execute` checks and charges in one synchronous step. It has no server to wait for.

In the third page a payment known to have failed gives its reservation back, so a later call for 60 is paid. A payment with an unknown outcome, such as a timeout, keeps its reservation, so a later call for 60 is refused.

The payment is a timer and its outcome is set by the script. The test does not cover a host and a service sharing one approval, or one approval used from several tabs or processes.

### Held is not spent

On the pages above, `get_mandate_status` gives the same figures for a payment that went through and for one with an unknown outcome. Two more variants report them apart: confirmed and held, for the amount and for the number of payments, and one figure for what is still available. The limit is checked against confirmed plus held. Both can be told later what happened to a held booking.

| What happens (limit 100, at most 2 payments) | Gives back by id, only while held | Gives back by position, with no check |
|---|---|---|
| An unknown 60 | 0 confirmed, 60 held | not run |
| 60 unknown, 25 paid, the 60 is reported failed twice, a new 60 is paid | 85 confirmed | see the next row |
| The same, then another 25 | refused, 85 taken | **paid: reports 85, 110 taken** |
| 60 unknown, it is reported failed, B (60) takes the freed amount, the failure is delivered again | nothing changes | **B is lost: 60 becomes 0, 40 available becomes 100** |

The last row compares the amounts, the use counts and the state of each booking immediately before and after the repeated failure, with B paid and with B still unknown. It shows the error without a further payment.

In the second column the repeated failure finds nothing to give back and removes the paid 25 from the record instead. The test reports what happened to a booking through a hook in the page that is not a tool, so a caller of the tools cannot settle a booking.

### The same booking twice

The limits do not stop a repeat. After an unknown outcome the caller cannot know whether the booking went through, and an identical call that still fits is booked with no question: on `heldApart`, 25 unknown and then 25 again leaves 25 confirmed and 25 held.

`askRepeat` is `heldApart` with one rule more. The same service and quantity, still held or confirmed in the last ten minutes, is not booked by a call. The call returns `needs_person`, the page asks, and a yes books it once, still inside the limits. A booking reported failed no longer counts, so it can be made again without a question.

| What happens | `heldApart` | `askRepeat` |
|---|---|---|
| Unknown 25, then 25 again | booked again, no question | asked, nothing booked |
| The person says no | not run | nothing booked |
| The person says yes | not run | booked once more |
| Paid 25, then 25 again at once | not run | asked |
| Unknown 25, reported failed, then 25 again | not run | booked, no question |
| Two calls for 25 together | not run | one booked, the other asks |

Not tested: Stop pressed while the question is open, the ten minutes running out, and a second, different repeat while one question is open (only one question is shown). "Same" means service and quantity exactly, so 25 and then two of 25 is not asked about. The answer is two ordinary page buttons: no tool can press them, but a script or a host that can drive the page can, as with the rest of this fixture. `index.html` as published has no unknown outcomes and is not changed, so it will book a repeat that fits.

## Run it

Needs Node 20 or later and Chromium with WebMCP enabled. It was tested on Chromium 153.0.8010.47 only. The call shapes it uses (`document.modelContext.registerTool`, `executeTool` with a JSON string) are Chromium 153's and the draft spec is still moving, so a newer build may need changes. The driver passes `--enable-features=WebMCP` itself.

```
npm install
CHROMIUM_PATH=/path/to/chromium node run.mjs
CHROMIUM_PATH=/path/to/chromium node in-flight.mjs
```

`CHROMIUM_PATH` is required because `playwright-core` does not ship a browser. If `playwright-core` is installed elsewhere, set `PLAYWRIGHT_DIR` to that `node_modules` directory. If your Chromium will not start without it, set `NO_SANDBOX=1`.

The driver runs 33 checks. It prints the browser version, one PASS or FAIL line per check (a scenario that cannot finish prints a FAIL line too), and the observed stale-handle error. It writes `last-run.json` and exits 1 if any check fails.

`in-flight.mjs` runs 27 cases, 5 times each (set `RUNS` to change that), and exits 1 if any run differs from what is expected. Two cases are expected to overspend, two to lose a booking and one to make the same booking twice.

To explore by hand, run `node serve.mjs` and open the printed address in a Chromium with `--enable-features=WebMCP`. The first Approve registers a throwaway passkey for `localhost` (it asks for a non-discoverable one, but some authenticators make a discoverable one anyway, and every reload makes a new one, so delete the "fixture" entries afterwards) and then asks for an assertion, so you will see two prompts. A virtual authenticator (DevTools, WebAuthn panel) is the easiest way through.

## Files

- `index.html`: the page and the tool registration.
- `serve.mjs`: a static server bound to localhost (WebAuthn needs a hostname, not an IP address).
- `run.mjs`: the driver and the checks.
- `in-flight.mjs`: two calls at once against one approval, on the page and variants of it, what the status should say about a payment with an unknown outcome, and asking before the same booking is made twice.
- `package.json` and `package-lock.json`: the one dependency (`playwright-core`, locked) and the two scripts.
- `LICENSE`: MIT.
- `.gitignore`: keeps `last-run.json` and `node_modules/` out of the repository.

## Provenance

Written with AI assistance (Claude Code) and run by the author. The results above are what the driver recorded on Chromium 153.0.8010.47.
