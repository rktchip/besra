/// <reference path="../pb_data/types.d.ts" />

routerAdd("GET", "/api/crm/deals/summary", (e) => {
  const records = $app.findRecordsByFilter("deals", "amount_cents > 0", "-created", 50, 0);
  return e.json(200, { count: records.length });
});

onRecordAfterCreateSuccess((e) => {
  e.next();
}, "deals");
