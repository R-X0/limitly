/**
 * Owner-only site analytics page served at /analytics. Self-contained HTML:
 * it fetches /api/analytics (signed-in admin session, or the ANALYTICS_TOKEN
 * entered here and kept in this browser) and renders with textContent only,
 * because paths and referrers are visitor-controlled strings.
 */
export const ANALYTICS_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>Limitly analytics</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #141413; --card: #1e1d1b; --card-2: #252320; --border: #2b2926;
    --fg: #faf9f5; --fg-2: #dcd7cc; --muted: #a39e93; --dim: #77726a;
    --clay: #d97757; --clay-soft: #ebb08f; --err: #e05a4f;
    --font: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 var(--font); }
  main { max-width: 1040px; margin: 0 auto; padding: 32px 16px 64px; }
  header { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 24px; }
  h1 { font-size: 22px; margin: 0; letter-spacing: -0.01em; }
  h2 { font-size: 13px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; margin: 0 0 12px; }
  a { color: var(--clay-soft); }
  .sub { color: var(--muted); font-size: 13px; }
  .tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 18px; min-width: 0; }
  .tile .v { font-size: 30px; font-weight: 600; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
  .tile .l { color: var(--muted); font-size: 13px; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  td { padding: 7px 0; border-top: 1px solid var(--border); vertical-align: middle; }
  tr:first-child td { border-top: 0; }
  td.k { max-width: 0; width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding-right: 12px; font-family: var(--mono); font-size: 13px; color: var(--fg-2); }
  td.n { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .bar { height: 4px; border-radius: 2px; background: var(--clay); opacity: 0.75; margin-top: 4px; }
  .chart { display: flex; align-items: flex-end; gap: 3px; height: 120px; }
  .chart div { flex: 1; min-width: 2px; background: var(--clay); border-radius: 3px 3px 0 0; opacity: 0.85; }
  .chart div:hover { opacity: 1; background: var(--clay-soft); }
  .axis { display: flex; justify-content: space-between; color: var(--dim); font-size: 12px; margin-top: 6px; }
  .empty { color: var(--dim); font-size: 14px; }
  form { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
  input { flex: 1; min-width: 200px; background: var(--card-2); border: 1px solid var(--border); border-radius: 10px; color: var(--fg); padding: 10px 12px; font: inherit; }
  button { background: var(--clay); color: #141413; border: 0; border-radius: 10px; padding: 10px 16px; font: inherit; font-weight: 600; cursor: pointer; }
  button.ghost { background: transparent; color: var(--muted); border: 1px solid var(--border); font-weight: 500; }
  .err { color: var(--err); font-size: 14px; margin-top: 8px; }
  [hidden] { display: none !important; }
  @media (max-width: 760px) {
    .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .grid2 { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<main>
  <header>
    <div>
      <h1>Site analytics</h1>
      <div class="sub" id="range">Last 30 days</div>
    </div>
    <div class="sub"><a href="/">limitly</a> · <button class="ghost" id="forget" hidden>Forget token</button></div>
  </header>

  <section class="card" id="locked" hidden>
    <h2>Locked</h2>
    <div class="sub">Enter the ANALYTICS_TOKEN set on the server. It is kept in this browser only.</div>
    <form id="tokenForm">
      <input id="token" type="password" autocomplete="off" placeholder="Analytics token" />
      <button type="submit">Unlock</button>
    </form>
    <div class="err" id="err" hidden></div>
  </section>

  <div id="stats" hidden>
    <div class="tiles">
      <div class="card tile"><div class="v" id="visits">0</div><div class="l">Page views</div></div>
      <div class="card tile"><div class="v" id="sessions">0</div><div class="l">Unique sessions</div></div>
      <div class="card tile"><div class="v" id="users">0</div><div class="l">Signed-in users</div></div>
      <div class="card tile"><div class="v" id="authed">0%</div><div class="l">Views while signed in</div></div>
    </div>
    <section class="card">
      <h2>Page views per day</h2>
      <div class="chart" id="chart"></div>
      <div class="axis"><span id="axisStart"></span><span id="axisEnd"></span></div>
    </section>
    <div class="grid2">
      <section class="card"><h2>Top referrers</h2><table id="refs"></table></section>
      <section class="card"><h2>Top pages</h2><table id="paths"></table></section>
    </div>
  </div>
</main>
<script>
(function () {
  var KEY = "limitly_analytics_token";
  var $ = function (id) { return document.getElementById(id); };
  function getToken() { try { return localStorage.getItem(KEY) || ""; } catch (e) { return ""; } }
  function setToken(t) { try { t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY); } catch (e) {} }
  var fmt = function (n) { return Number(n || 0).toLocaleString(); };

  function table(el, rows, empty) {
    el.textContent = "";
    if (!rows.length) {
      var tr0 = el.insertRow(); var td0 = tr0.insertCell(); td0.className = "empty"; td0.textContent = empty; return;
    }
    var max = rows[0].count || 1;
    rows.forEach(function (r) {
      var tr = el.insertRow();
      var k = tr.insertCell(); k.className = "k"; k.textContent = r.key; k.title = r.key;
      var bar = document.createElement("div"); bar.className = "bar"; bar.style.width = Math.max(2, (r.count / max) * 100) + "%";
      k.appendChild(bar);
      var n = tr.insertCell(); n.className = "n"; n.textContent = fmt(r.count);
    });
  }

  function render(d) {
    $("locked").hidden = true; $("stats").hidden = false; $("forget").hidden = !getToken();
    $("range").textContent = "Last " + d.days + " days, since " + d.since.slice(0, 10);
    $("visits").textContent = fmt(d.totalVisits);
    $("sessions").textContent = fmt(d.uniqueSessions);
    $("users").textContent = fmt(d.authenticatedUsers);
    $("authed").textContent = d.totalVisits ? Math.round((d.authenticatedVisits / d.totalVisits) * 100) + "%" : "0%";
    // One bar per calendar day, including days with no views.
    var byDate = {}; d.daily.forEach(function (x) { byDate[x.date] = x; });
    var days = [], start = new Date(d.since);
    for (var i = 1; i <= d.days; i++) {
      var day = new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10);
      days.push(byDate[day] || { date: day, visits: 0, sessions: 0 });
    }
    var max = Math.max.apply(null, days.map(function (x) { return x.visits; }).concat([1]));
    var chart = $("chart"); chart.textContent = "";
    days.forEach(function (x) {
      var b = document.createElement("div");
      b.style.height = (x.visits ? Math.max(3, (x.visits / max) * 100) : 1) + "%";
      b.title = x.date + ": " + fmt(x.visits) + " views, " + fmt(x.sessions) + " sessions";
      chart.appendChild(b);
    });
    $("axisStart").textContent = days[0].date; $("axisEnd").textContent = days[days.length - 1].date;
    table($("refs"), d.topReferrers, "No visits yet");
    table($("paths"), d.topPaths, "No visits yet");
  }

  function load() {
    var t = getToken();
    fetch("/api/analytics", { headers: t ? { "x-analytics-token": t } : {}, credentials: "same-origin" })
      .then(function (r) {
        if (r.status === 403) {
          $("stats").hidden = true; $("locked").hidden = false; $("forget").hidden = true;
          if (t) { setToken(""); $("err").hidden = false; $("err").textContent = "That token was not accepted."; }
          return null;
        }
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .then(function (d) { if (d) render(d); })
      .catch(function (e) { $("locked").hidden = false; $("err").hidden = false; $("err").textContent = "Could not load analytics: " + e.message; });
  }

  $("tokenForm").addEventListener("submit", function (e) {
    e.preventDefault(); $("err").hidden = true;
    setToken($("token").value.trim()); $("token").value = ""; load();
  });
  $("forget").addEventListener("click", function () { setToken(""); load(); });
  load();
})();
</script>
</body>
</html>
`;
