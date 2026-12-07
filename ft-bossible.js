/* Sends every intake and contact form on this site into Bossible as well,
   so Ivy can pick it up. Formspree still gets everything, same as before. */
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
    if (files) out.photos_and_videos = files + " file(s) were sent with the website form. See the Formspree email.";
    out.form_page = page;
    return out;
  }

  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    var body = init && init.body;
    var p = real.apply(this, arguments);
    if (url.indexOf("formspree.io") !== -1 && typeof FormData !== "undefined" && body instanceof FormData) {
      var data;
      try { data = toJson(body); } catch (e) { return p; }
      p.then(function (res) {
        if (!res || !res.ok) return;
        real(URL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(data), keepalive: true }).catch(function () {});
      }).catch(function () {});
    }
    return p;
  };
})();
