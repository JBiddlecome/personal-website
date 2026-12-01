// Runs the planner off the main thread so the page stays responsive while it solves.
importScripts('/buildv2/vendor/highs.js', '/buildv2/planner.js');
const solver = Module({ locateFile: (file) => '/buildv2/vendor/' + file });
onmessage = async (e) => {
  try {
    // type 'cover' = the cover comparison table; anything else = the plan.
    const work = e.data.type === 'cover' ? Planner.coverTable : Planner.plan;
    postMessage({ id: e.data.id, type: e.data.type, result: work(e.data.sheets, e.data.settings, await solver) });
  } catch (err) {
    postMessage({ id: e.data.id, type: e.data.type, error: err.message || String(err) });
  }
};
