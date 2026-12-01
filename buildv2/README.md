# Buying planner (/buildv2)

Reads a planning workbook (.xlsx) and recommends a buying plan for the next 26 weeks: what to order, from which
vendor, for which warehouse, how many and when, including transfers. It aims for the most profit, not the fewest
stockouts. The plan is rebuilt in a few seconds whenever the workbook, an input cell or a setting changes.

Round 2 adds three things, each read from its own (optional) sheet: sales events on top of the baseline, cover for
lanes that run late, and delay notices with costed responses.

## How it works

1. **Read** (`web/planner.js`, `parse`). The sheets are read by column name. Vendor rules are taken from their
   text ("Full 40ft container only (2300 cu ft usable)", "1.5x container cost", "20 units per order"), so changing a
   number in the workbook changes the plan. Bad input is reported by sheet and row.
2. **Roll forward** (`rollForward`). The Inventory sheet is a stock count taken on "Today". If sales have been entered
   for weeks after that date, the plan as it stood on Today is rebuilt, its orders and transfers for those weeks are
   assumed placed, and those weeks are replayed with the actual sales. The resulting stock, backorders and shipments
   still on their way become the starting point, and the 26 weeks start the Monday after the last entered week.
   After a real stock count, update Inventory and Today and the roll starts again from there.
3. **Forecast** (`forecast`). A flat everyday rate per product and warehouse: the average of the last 8 everyday weeks.
   Weeks that were not everyday demand are left out entirely, not capped: weeks named in `leaveOut` (an event or a
   one-off order), weeks a past event on the Events sheet touched, zero-sales weeks with nothing on hand (a
   stockout), and any other spike week, which is flagged.
   **Events** (`liftAt`): each planning week's demand is that rate times the event's lift, for every week the event
   touches. A hot-buy product uses its own lift. Overlapping events do not stack; the bigger lift applies.
4. **Lateness** (`delayModel`). From the Delay history sheet: days late = real arrival minus (order date + quoted
   lead time), per lane (route origin and warehouse) and season. Shipments whose order-to-quoted-arrival window
   contained Lunar New Year are their own season, for origins the history shows it hitting. A lane with fewer than
   3 shipments in a season borrows its origin's shipments to every warehouse. The plan counts on each order landing
   on its quoted date plus cover: the chosen share of that history (`coverQ`, default 9 in 10), rounded to whole
   weeks. Warehouse space is still checked from the quoted date, in case it lands on time.
5. **Model** (`buildLp`). A linear program over weekly stock, sales, backorders, orders and transfers. It maximises
   sales minus goods, freight, holding, cost of cash and a charge for sitting under the safety buffer. Space is a
   limit per warehouse. It plans 26 weeks past the horizon so late orders still have demand to serve.
6. **Solve** (`solve`). Whole containers, order minimums and whole pallets are decided week by week: commit to a
   whole container when it is first needed, or rest that lane for a few weeks, whichever earns more. Each decision
   is a millisecond re-solve with the HiGHS solver (compiled to WebAssembly, `web/vendor/`).
7. **Replay** (`simulate`). The plan is run forward one week at a time with plain arithmetic. Every number on the
   page comes from this replay, not from the solver. Backorders are served oldest first, so the replay also says
   how many customers wait, for how long, and how many cancel.
8. **Delay notices** (`plan`, `applyNotice`). Each row of the Delay notices sheet moves one shipment on the way to
   its new date; a held shipment with no date is assumed as late as the worst that lane has run. For each notice,
   in order: the plan is replayed unchanged against the new date (what runs short, where, when, how many, and the
   customers behind it), then the model is re-solved with part of the plan held fixed to cost each response: move
   stock, also buy from fast suppliers, also change container orders. Only the late shipment's products may change,
   and only orders placed before the late stock lands. The response that changes least among those close to the
   best is recommended; the one picked on the page is written to the sheet's `response` column and becomes the plan
   the next notice starts from. Solved models are remembered, so changing one notice re-solves only what it touches.
9. **What cover costs** (`coverTable`). The plan is rebuilt at each cover level and each plan is replayed with
   shipments landing as quoted, typically late, badly late, and in 200 random draws from the delay history.

The page (`web/index.html`, `web/app.js`) runs all of this in the browser inside `web/worker.js`. The server
(`api.js`) only checks the password and stores the current workbook (Postgres, or `data/` locally). The workbook is
not in this repository.

## Run it

```
node buildv2/test.js path/to/workbook.xlsx            # prints the forecast, the plan and totals, then checks them
node buildv2/test.js path/to/workbook.xlsx '{"pbReadyDays":75,"demandMult":1.2,"coverQ":0.5}'
BUILDV2_PASSWORD=... node server.js                    # then open /buildv2
```

Settings and their defaults are at the top of `web/planner.js`.

## Checks in test.js

Stock never goes negative, loads are whole units, containers are full and fit, order minimums are met, no
warehouse overflows, and the plan beats doing nothing. It also prints how far the plan sits under the solver's
upper bound.

Round 2: every week's demand is the baseline times its lift; a past event leaves the baseline; cover grows with
caution, is never smaller across Lunar New Year, and is zero when switched off; no order is counted on before its
quoted date; waiting customers add up to the backlog; "keep the plan" changes nothing, "move stock" changes
transfers only, "buy fast" leaves containers alone, and no response beats the recommended one by more than the
margin; a notice that matches no shipment is flagged instead of stopping the plan.

## Known limits

- The workbook has no list of open customer orders, so "customers affected" are counts from the forecast (one unit
  per order), not named orders. An "Open orders" sheet (order, product, warehouse, date) would let it list them.
- Cover is whole weeks, so up to 3 days late counts as on time.
- Transfers between warehouses are assumed to run on time; the Delay history sheet has no transfer rows.
- Replays behind the cover table do not re-plan when a shipment is late, so lateness looks dearer than it would be
  with someone reacting. That is the same for every cover level.
- Delay notices apply to the stock position after any roll-forward. A notice for a shipment the roll has already
  landed is flagged as matching nothing.
