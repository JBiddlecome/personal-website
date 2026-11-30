# Buying planner (/buildv1)

Reads a planning workbook (.xlsx) and recommends a buying plan for the next 26 weeks: what to order, from which
vendor, for which warehouse, how many and when, including transfers. It aims for the most profit, not the fewest
stockouts. The plan is rebuilt in about three seconds whenever the workbook, an input cell or a setting changes.

## How it works

1. **Read** (`web/planner.js`, `parse`). The seven sheets are read by column name. Vendor rules are taken from their
   text ("Full 40ft container only (2300 cu ft usable)", "1.5x container cost", "20 units per order"), so changing a
   number in the workbook changes the plan. Bad input is reported by sheet and row.
2. **Roll forward** (`rollForward`). The Inventory sheet is a stock count taken on "Today". If sales have been entered
   for weeks after that date, the plan as it stood on Today is rebuilt, its orders and transfers for those weeks are
   assumed placed, and those weeks are replayed with the actual sales. The resulting stock, backorders and shipments
   still on their way become the starting point, and the 26 weeks start the Monday after the last entered week.
   After a real stock count, update Inventory and Today and the roll starts again from there.
3. **Forecast** (`forecast`). A flat weekly rate per product and warehouse: the average of the last 8 clean weeks.
   Zero-sales weeks with nothing on hand are treated as a stockout and dropped. Spike weeks are capped.
4. **Model** (`buildLp`). A linear program over weekly stock, sales, backorders, orders and transfers. It maximises
   sales minus goods, freight, holding, cost of cash and a charge for sitting under the safety buffer. Space is a
   limit per warehouse. It plans 26 weeks past the horizon so late orders still have demand to serve.
5. **Solve** (`solve`). Whole containers, order minimums and whole pallets are decided week by week: commit to a
   whole container when it is first needed, or rest that lane for a few weeks, whichever earns more. Each decision
   is a millisecond re-solve with the HiGHS solver (compiled to WebAssembly, `web/vendor/`).
6. **Replay** (`simulate`). The plan is run forward one week at a time with plain arithmetic. Every number on the
   page comes from this replay, not from the solver.

The page (`web/index.html`, `web/app.js`) runs all of this in the browser inside `web/worker.js`. The server
(`api.js`) only checks the password and stores the current workbook (Postgres, or `data/` locally). The workbook is
not in this repository.

## Run it

```
node buildv1/test.js path/to/workbook.xlsx            # prints the forecast, the plan and totals, then checks them
node buildv1/test.js path/to/workbook.xlsx '{"pbReadyDays":75,"demandMult":1.2}'
BUILDV1_PASSWORD=... node server.js                    # then open /buildv1
```

Settings and their defaults are at the top of `web/planner.js`.

## Checks in test.js

Stock never goes negative, loads are whole units, containers are full and fit, order minimums are met, no
warehouse overflows, and the plan beats doing nothing. It also prints how far the plan sits under the solver's
upper bound (0.7% on the sample workbook).
