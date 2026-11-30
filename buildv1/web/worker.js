// Runs the planner off the main thread so the page stays responsive while it solves.
importScripts('/buildv1/vendor/highs.js', '/buildv1/planner.js');
const solver = Module({ locateFile: (file) => '/buildv1/vendor/' + file });
onmessage = async (e) => {
  try {
    postMessage({ id: e.data.id, result: Planner.plan(e.data.sheets, e.data.settings, await solver) });
  } catch (err) {
    postMessage({ id: e.data.id, error: err.message || String(err) });
  }
};
