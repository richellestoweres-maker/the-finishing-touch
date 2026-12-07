/* Sends every intake form on this site into Bossible as well, photos and
   videos included, so Ivy can pick it up. Formspree still gets everything. */
(function () {
  var URL = "https://getbossible.com/api/intake/xdcWUMVUWf0TcQ0BmCHr?key=ea05273736c3d6cbedc72da3b2a6e03497ff";
  var SERVICE = {
    "intake-cleaning": "Cleaning", "intake-homereset": "Home Reset", "intake-organizing": "Organizing",
    "intake-holiday": "Holiday Decorating", "intake-decor": "Decorating", "intake-staging": "Staging & Styling",
    "intake-interiordesign": "Interior Design", "intake-virtualdesign": "Virtual Design"
  };
  var SKIP = { viewport: 1, page: 1, _subject: 1, "_gotcha": 1 };
  var page = (location.pathname.split("/").pop() || "").replace(".html", "");
  var real = window.fetch;
  if (!real || window.__ftBossible) return;
  window.__ftBossible = true;

  var BUCKET = "bossible-6c834.firebasestorage.app";
  var FOLDER = "businesses/xdcWUMVUWf0TcQ0BmCHr/intake/web" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  // Photos and videos go straight into Bossible's storage, then the request lists them.
  function upload(fd) {
    var jobs = [];
    fd.forEach(function (v, k) {
      if (typeof File === "undefined" || !(v instanceof File) || !v.size) return;
      if (!/^(image|video)\//.test(v.type) || v.size > 50 * 1024 * 1024) return;
      var path = FOLDER + "/" + Date.now() + "_" + jobs.length + "_" + v.name.replace(/[^\w.]+/g, "_");
      jobs.push(real("https://firebasestorage.googleapis.com/v0/b/" + BUCKET + "/o?uploadType=media&name=" + encodeURIComponent(path), {
        method: "POST", headers: { "Content-Type": v.type }, body: v
      }).then(function (r) { return r.ok ? { path: path, name: v.name, type: v.type, question: k } : null; }).catch(function () { return null; }));
    });
    return Promise.all(jobs).then(function (list) { return list.filter(Boolean); });
  }

  function toJson(fd) {
    var out = {}, files = 0;
    fd.forEach(function (v, k) {
      if (SKIP[k]) return;
      if (typeof File !== "undefined" && v instanceof File) { if (v.size) files++; return; }
      if (out[k] !== undefined) out[k] = [].concat(out[k], v); else out[k] = v;
    });
    if (!out.service) out.service = SERVICE[page] || "Website request";
    var c = out.consent_marketing_sms || out.consent_sms_email || out.consent_updates;
    if (c) out.consent = "yes";
    out.form_page = page;
    return out;
  }

  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    var body = init && init.body;
    var p = real.apply(this, arguments);
    if (url.indexOf("formspree.io") !== -1 && typeof FormData !== "undefined" && body instanceof FormData) {
      var data, uploads;
      try { data = toJson(body); uploads = upload(body); } catch (e) { return p; }
      Promise.all([p, uploads]).then(function (both) {
        var res = both[0];
        if (!res || !res.ok) return;
        data.files = both[1];
        real(URL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(data), keepalive: true }).catch(function () {});
      }).catch(function () {});
    }
    return p;
  };
})();
