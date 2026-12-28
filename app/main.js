// TV Home page. ES5 on purpose: the 2018 TV's browser engine is old.
// Everything that needs the TV or a token goes through the module's service on
// 127.0.0.1:8197. Opened on a computer without the service, the page shows
// sample data. Remote data is only written with textContent, never as HTML.
(function () {
  'use strict';
  var API = 'http://127.0.0.1:8197';
  var $ = function (id) { return document.getElementById(id); };
  var prefs = load('tvhome.prefs', {});
  var DEFAULTS = { theme: 'night', ha: true, notices: true, feed: true, live: true, wall: null, apps: null };
  for (var d in DEFAULTS) if (prefs[d] === undefined) prefs[d] = DEFAULTS[d];
  var recent = load('tvhome.recent', []);
  var preview = false, cfg = {}, cfgVersion = 0;
  var data = { cw: [], next: [], latest: [], ha: null, inputs: null };
  var lastJson = {};

  // --- small helpers --------------------------------------------------------

  function load(k, f) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : f; } catch (e) { return f; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage off */ } }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); return n; }
  function bgUrl(node, u) { if (u) node.style.backgroundImage = 'url("' + String(u).replace(/["\\\n]/g, '') + '")'; }
  function initials(s) { return String(s || '?').replace(/[^A-Za-z0-9஀-௿ ]/g, '').split(' ').filter(Boolean).slice(0, 2).map(function (w) { return w.charAt(0); }).join('').toUpperCase() || '•'; }
  // WHY: skip DOM work when a poll returns the same data as last time
  function changed(k, v) { var j = JSON.stringify(v); if (lastJson[k] === j) return false; lastJson[k] = j; return true; }
  function hue(s) { var h = 0; s = String(s || ''); for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360; return h; }

  function api(path, body) {
    var opts = { method: body ? 'POST' : 'GET', headers: { 'X-TVHome': '1' }, cache: 'no-store' };
    if (body) { opts.body = body; opts.headers['Content-Type'] = 'text/plain'; }
    return fetch(API + path, opts).then(function (res) {
      return res.json().then(function (j) { if (!res.ok) throw new Error(j.error || ('HTTP ' + res.status)); return j; });
    });
  }

  function toast(msg, label, ms) {
    var t = clear($('toast'));
    if (label) t.appendChild(el('b', null, label));
    t.appendChild(document.createTextNode(msg));
    t.className = 'on';
    clearTimeout(toast.h); toast.h = setTimeout(function () { t.className = ''; }, ms || 2600);
  }
  function fail(what) { return function (e) { toast(what + ': ' + e.message); }; }

  // --- clock and the digit field ------------------------------------------

  var lastMin = -1;
  function tick() {
    var n = new Date();
    if (n.getMinutes() === lastMin) return;
    lastMin = n.getMinutes();
    var hm = pad(n.getHours()) + ':' + pad(n.getMinutes());
    $('hm').textContent = hm;
    digits(hm);
  }

  // A faint grid of digits with the time hidden in it. Drawn once a minute.
  function digits(hm) {
    var cv = $('digits'), g = cv.getContext('2d'), W = cv.width, H = cv.height, step = 46, seed = 7 + lastMin;
    var rgb = prefs.theme === 'day' ? '18,20,26' : '244,245,248';
    function rnd() { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; }
    g.clearRect(0, 0, W, H);
    g.textAlign = 'center'; g.textBaseline = 'middle'; g.font = '300 20px "Helvetica Neue", sans-serif';
    for (var y = 30; y < H; y += step) for (var x = 30; x < W; x += step) {
      g.fillStyle = 'rgba(' + rgb + ',' + (0.04 + rnd() * 0.07).toFixed(3) + ')';
      g.fillText(String(Math.floor(rnd() * 10)), x, y);
    }
    var glyphs = hm.split(''), start = 18 - glyphs.length * 2;
    g.font = '300 54px "Helvetica Neue", sans-serif';
    for (var i = 0; i < glyphs.length; i++) {
      var gx = 30 + step * (start + i * 2), gy = 30 + step * 3;
      g.clearRect(gx - 40, gy - 34, 80, 68);
      g.fillStyle = glyphs[i] === ':' ? 'rgba(255,90,60,.85)' : 'rgba(' + rgb + ',.6)';
      g.fillText(glyphs[i], gx, gy);
    }
  }

  // --- weather: now and the next hours, as pictograms -----------------------

  var WX = { 0: 'Bezchmurnie', 1: 'Prawie bezchmurnie', 2: 'Częściowe zachmurzenie', 3: 'Pochmurno', 45: 'Mgła', 48: 'Mgła ze szronem',
    51: 'Lekka mżawka', 53: 'Mżawka', 55: 'Gęsta mżawka', 56: 'Marznąca mżawka', 57: 'Marznąca mżawka', 61: 'Lekki deszcz', 63: 'Deszcz', 65: 'Ulewny deszcz',
    66: 'Marznący deszcz', 67: 'Marznący deszcz', 71: 'Lekki śnieg', 73: 'Śnieg', 75: 'Intensywny śnieg', 77: 'Ziarnisty śnieg',
    80: 'Przelotny deszcz', 81: 'Przelotny deszcz', 82: 'Gwałtowne ulewy', 85: 'Przelotny śnieg', 86: 'Przelotny śnieg', 95: 'Burza', 96: 'Burza z gradem', 99: 'Burza z gradem' };

  function svg(tag, attrs, parent) {
    var e = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }

  function wxIcon(code, day) {
    var s = svg('svg', { viewBox: '0 0 100 100' }), i, a;
    var kind = code <= 1 ? 'clear' : code === 2 ? 'partly' : code === 3 ? 'cloud' : code <= 48 ? 'fog' : code >= 95 ? 'storm'
      : (code >= 71 && code <= 77) || code === 85 || code === 86 ? 'snow' : 'rain';
    function sun(cx, cy, r) {
      for (i = 0; i < 8; i++) {
        a = i * Math.PI / 4;
        svg('line', { x1: cx + Math.cos(a) * r * 1.35, y1: cy + Math.sin(a) * r * 1.35, x2: cx + Math.cos(a) * r * 1.8, y2: cy + Math.sin(a) * r * 1.8, stroke: '#ffc02e', 'stroke-width': r * .24, 'stroke-linecap': 'round' }, s);
      }
      svg('circle', { cx: cx, cy: cy, r: r, fill: '#ffc02e' }, s);
    }
    function moon(x, y, k) { svg('path', { d: 'M24 4 A22 22 0 1 0 44 32 A18 18 0 0 1 24 4 Z', fill: '#d9def0', transform: 'translate(' + x + ',' + y + ') scale(' + k + ')' }, s); }
    function cloud(y, fill) {
      var g = svg('g', { fill: fill, transform: 'translate(0,' + y + ')' }, s);
      svg('circle', { cx: 32, cy: 46, r: 15 }, g); svg('circle', { cx: 52, cy: 36, r: 21 }, g); svg('circle', { cx: 72, cy: 47, r: 14 }, g);
      svg('rect', { x: 17, y: 44, width: 69, height: 17, rx: 8.5 }, g);
    }
    if (kind === 'clear') { if (day) sun(50, 50, 24); else moon(22, 20, 1.2); }
    else if (kind === 'partly') { if (day) sun(66, 32, 16); else moon(50, 6, .85); cloud(20, '#c9d1e0'); }
    else if (kind === 'cloud') cloud(6, '#b4bdce');
    else if (kind === 'fog') { cloud(-8, '#b4bdce'); for (i = 0; i < 3; i++) svg('line', { x1: 20 + i * 5, x2: 84 - i * 6, y1: 64 + i * 11, y2: 64 + i * 11, stroke: '#9aa4b8', 'stroke-width': 5, 'stroke-linecap': 'round' }, s); }
    else {
      cloud(-8, kind === 'storm' ? '#8d97ab' : '#b4bdce');
      if (kind === 'rain') for (i = 0; i < 3; i++) svg('line', { x1: 36 + i * 17, y1: 63, x2: 30 + i * 17, y2: 82, stroke: '#4aa8ff', 'stroke-width': 5.5, 'stroke-linecap': 'round' }, s);
      if (kind === 'snow') [[32, 66], [52, 66], [72, 66], [42, 82], [62, 82]].forEach(function (p) { svg('circle', { cx: p[0], cy: p[1], r: 4.5, fill: '#e9f3ff', stroke: '#8cb8e8', 'stroke-width': 1 }, s); });
      if (kind === 'storm') svg('path', { d: 'M54 54 L38 76 L50 76 L44 95 L66 69 L53 69 L61 54 Z', fill: '#ffc02e' }, s);
    }
    return s;
  }

  function drawWeather(j) {
    var w = clear($('weather')), hrs = clear($('hours')), cur = j.current, hr = j.hourly, t = el('div', 'wt'), shown = 0;
    w.appendChild(wxIcon(cur.weather_code, cur.is_day !== 0));
    t.appendChild(el('div', 'deg', Math.round(cur.temperature_2m) + '°'));
    t.appendChild(el('div', 'desc', WX[cur.weather_code] || ''));
    if (cfg.city) t.appendChild(el('div', 'city', cfg.city));
    w.appendChild(t);
    for (var i = 0; i < hr.time.length && shown < 5; i++) {
      if (hr.time[i] <= cur.time) continue;
      var c1 = el('div', null, hr.time[i].slice(11, 16));
      c1.appendChild(wxIcon(hr.weather_code[i], hr.is_day[i] !== 0));
      c1.appendChild(el('b', null, Math.round(hr.temperature_2m[i]) + '°'));
      hrs.appendChild(c1); shown++;
    }
  }

  function weather() {
    // WHY: without a place, a default city would show someone else's weather
    if (!cfg.lat || !cfg.lon) {
      clear($('hours')); clear($('weather'));
      if (preview) return drawWeather(SAMPLE.wx);
      return $('weather').appendChild(el('div', 'note', 'Pogoda: ustaw miejscowość z telefonu (APPS → Settings)'));
    }
    fetch('https://api.open-meteo.com/v1/forecast?latitude=' + encodeURIComponent(cfg.lat) + '&longitude=' + encodeURIComponent(cfg.lon) +
      '&current=temperature_2m,weather_code,is_day&hourly=temperature_2m,weather_code,is_day&forecast_days=2&timezone=auto', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(drawWeather)
      .catch(function () { clear($('hours')); clear($('weather')).appendChild(el('div', 'note', (cfg.city ? cfg.city + ' · ' : '') + 'brak danych o pogodzie')); });
  }

  // --- background picture ---------------------------------------------------

  var GRADS = [
    { id: 'none', title: 'Domyślne', css: 'linear-gradient(135deg, #121520, #07080c)' },
    { id: 'dusk', title: 'Zmierzch', css: 'linear-gradient(160deg, #1d2b64, #7a3b69 60%, #f08a5d)' },
    { id: 'sea', title: 'Morze', css: 'linear-gradient(160deg, #021b3a, #0b6e8f 65%, #63c7b2)' },
    { id: 'forest', title: 'Las', css: 'linear-gradient(160deg, #0b1f17, #1f5b43 60%, #9dbb6a)' },
    { id: 'plum', title: 'Śliwka', css: 'linear-gradient(160deg, #150c25, #4b2a7b 60%, #b75fa9)' },
    { id: 'graphite', title: 'Grafit', css: 'linear-gradient(160deg, #15171c, #3a3f4b)' }
  ];
  function gradCss(id) { for (var i = 0; i < GRADS.length; i++) if (GRADS[i].id === id) return GRADS[i].css; return ''; }
  function wallUrl(w) { return API + '/wall/' + w.src + '/' + encodeURIComponent(w.id) + '/l'; }

  var wallReq = 0;
  function body(extra) { document.body.className = prefs.theme + extra + (C && !C.full ? ' pip' : ''); }
  function look() {
    var w = prefs.wall, req = ++wallReq;
    body('');
    if (!w) return;
    if (w.src === 'grad') { $('wall').style.backgroundImage = gradCss(w.id); body(' wall'); return; }
    // Shown only once it has loaded, so a missing picture leaves the normal background.
    var im = new Image();
    im.onload = function () { if (req !== wallReq) return; bgUrl($('wall'), im.src); body(' wall'); };
    im.onerror = function () {
      if (req !== wallReq) return;
      if (look.tries++ < 4) setTimeout(function () { if (req === wallReq) look(); }, 5000); else toast('Nie udało się wczytać zdjęcia tła');
    };
    im.src = wallUrl(w);
  }
  look.tries = 0;

  function setWall(w) { prefs.wall = w; save('tvhome.prefs', prefs); look.tries = 0; look(); closeOverlay(); toast(w ? 'Ustawiono nowe tło' : 'Przywrócono domyślne tło'); }

  // --- data -----------------------------------------------------------------

  var SAMPLE = {
    wx: { current: { time: '2026-01-01T12:00', temperature_2m: 3, weather_code: 2, is_day: 1 }, hourly: { time: ['2026-01-01T13:00', '2026-01-01T14:00', '2026-01-01T15:00', '2026-01-01T16:00', '2026-01-01T17:00'],
      temperature_2m: [3, 4, 3, 1, 0], weather_code: [0, 3, 61, 71, 95], is_day: [1, 1, 1, 0, 0] } },
    cw: [{ key: 's1', source: 'Netflix', title: 'The Long Harbour', sub: 'Season 2 · Episode 4', pct: 62, left: 38, action: 'open' },
      { key: 's2', source: 'Jellyfin', title: 'Paper Moons', sub: '2024', pct: 35, left: 72, action: 'play', forget: true },
      { key: 's3', source: 'Prime Video', title: 'Signal North', sub: 'Season 1 · Episode 8', pct: 18, left: 44, action: 'open' }],
    latest: [{ key: 's4', source: 'Jellyfin', title: 'Vaanam', sub: '2011', action: 'play' }, { key: 's5', source: 'Jellyfin', title: 'Blue Hour', sub: '2024', action: 'play' }],
    ha: { values: [{ id: 'light.a', label: 'Lampa w salonie', value: 'Wł.', kind: 'toggle', on: true }, { id: 'switch.b', label: 'Gniazdko', value: 'Wył.', kind: 'toggle' }, { id: 'sensor.c', label: 'Wilgotność', value: '51', unit: '%', kind: 'reading' }],
      control: { name: 'Guest room', on: true, mode: 'cool', target: 24, now: 23.5, min: 16, max: 30, step: 1 }, notice: null },
    inputs: [{ name: 'HDMI 1', connected: true }, { name: 'HDMI 2', connected: false }, { name: 'HDMI 3', connected: false }]
  };

  function loadMedia(force) {
    if (preview) { data.cw = SAMPLE.cw; data.latest = SAMPLE.latest; return rebuild(); }
    api('/media' + (force ? '?force=1' : '')).then(function (m) { data.cw = m.cw; data.next = m.next; data.latest = m.latest; rebuild(); }).catch(function () { /* next poll */ });
  }

  var seenNotice = load('tvhome.notice', '');
  function loadHa() {
    if (!prefs.ha) { data.ha = null; guestLine(); return rebuild(); }
    if (preview) { data.ha = SAMPLE.ha; guestLine(); return rebuild(); }
    api('/ha').then(function (h) {
      data.ha = h; guestLine(); rebuild();
      if (prefs.notices && h.notice && h.notice.at !== seenNotice) {
        if (seenNotice) toast(h.notice.text, 'HOME ASSISTANT', 9000);
        seenNotice = h.notice.at; save('tvhome.notice', seenNotice);
      }
    }).catch(function () { data.ha = null; guestLine(); });
  }

  function guestLine() {
    var g = clear($('guestline')), h = data.ha;
    if (!h) return;
    var c = h.control;
    if (c) { g.appendChild(document.createTextNode(c.name + ' ')); if (c.now != null) g.appendChild(el('b', null, c.now + '°')); }
    h.values.filter(function (v) { return v.kind === 'reading' && v.unit; }).slice(0, 3).forEach(function (v) { g.appendChild(document.createTextNode((g.firstChild ? ' · ' : '') + v.value + (v.unit === '%' ? '%' : v.unit ? ' ' + v.unit : ''))); });
    if (c) g.appendChild(document.createTextNode(' · AC ' + (c.on ? c.mode + (c.target != null ? ' to ' + c.target + '°' : '') : 'off')));
  }

  function loadInputs() {
    if (preview) { data.inputs = SAMPLE.inputs; return rebuild(); }
    api('/inputs').then(function (i) { data.inputs = i; rebuild(); }).catch(function () { data.inputs = null; });
  }

  // --- shelves --------------------------------------------------------------

  var APPS = [{ app: 'canal', title: 'CANAL+', mark: 'CANAL+' }, { app: 'youtube', title: 'YouTube', mark: '▶ YouTube' }, { app: 'netflix', title: 'Netflix', mark: 'N' }, { app: 'prime', title: 'Prime Video', mark: 'prime' },
    { app: 'disney', title: 'Disney+', mark: 'Disney+' }, { app: 'skyshowtime', title: 'SkyShowtime', mark: 'Sky' }];
  // The user's own choice, or the list above until they change it.
  function myApps() { return prefs.apps || APPS; }
  function sameApp(a, b) { return String(a.title).toLowerCase().replace(/[^a-z0-9]/g, '') === String(b.title).toLowerCase().replace(/[^a-z0-9]/g, ''); }
  function appIndex(x) { var l = myApps(); for (var i = 0; i < l.length; i++) if (sameApp(l[i], x)) return i; return -1; }
  function saveApps(l) { prefs.apps = l; save('tvhome.prefs', prefs); }
  function togglePin(x) {
    var l = myApps().slice(), i = appIndex(x);
    if (i >= 0) { l.splice(i, 1); saveApps(l); return toast('Usunięto z ekranu: ' + x.title); }
    var known = APPS.filter(function (a) { return sameApp(a, x); })[0];
    l.push(known || { id: x.id, title: x.title, mark: x.title });
    saveApps(l); toast('Dodano na ekran: ' + x.title);
  }
  var WALL_CATS = [{ cat: 'wall:web', title: 'Galeria online' }, { cat: 'wall:own', title: 'Moje zdjęcia' }, { cat: 'wall:grad', title: 'Kolory i domyślne' }];
  var APP_CATS = [{ cat: 'apps', title: 'Otwórz aplikację' }, { cat: 'apps:pick', title: 'Dodaj lub usuń' }];
  var MOVIE_CATS = [
    { cat: 'live:tam:Movies', title: 'Tamil movie channels', sub: 'Live · Tamil' },
    { cat: 'live:eng:Movies', title: 'English movie channels', sub: 'Live · English' },
    { cat: 'live:eng:Classic', title: 'Classic channels', sub: 'Live · English' },
    { cat: 'live:eng:Series', title: 'Series channels', sub: 'Live · English' },
    { cat: 'archive', title: 'Free classics', sub: 'On demand · English' }
  ];
  var JF_CATS = [
    { cat: 'tamil', title: 'Tamil Movies', sub: 'Jellyfin library' },
    { cat: 'english', title: 'English Movies', sub: 'Jellyfin library' },
    { cat: 'hindi', title: 'Hindi Movies', sub: 'Jellyfin library' },
    { cat: 'shows', title: 'Shows', sub: 'Jellyfin library' }
  ];
  var shelves = [], t = 0, c = 0, mem = {}, current = null, editing = null;

  function buildShelves() {
    var out = [];
    var cw = data.cw.concat(data.next).map(function (x) { var y = {}; for (var k in x) y[k] = x[k]; y.type = 'card'; y.shelf = 'Continue'; return y; });
    if (cw.length) out.push({ id: 'cw', name: 'CONTINUE', items: cw });
    var apps = myApps().map(function (a) { return { type: 'app', app: a.app, id: a.id, title: a.title, mark: a.mark, key: 'app:' + (a.app || a.id) }; });
    apps.push({ type: 'guide', mode: 'apps', cat: 'apps', title: 'Wszystkie aplikacje', sub: 'Otwórz lub dodaj', key: 'g:apps' });
    apps.push({ type: 'sep' });
    (data.inputs || [{ name: 'HDMI 1', connected: null }, { name: 'HDMI 2', connected: null }, { name: 'HDMI 3', connected: null }]).forEach(function (i) {
      apps.push({ type: 'input', title: i.name, connected: i.connected, key: 'in:' + i.name });
    });
    apps.push({ type: 'sep' });
    apps.push({ type: 'guide', mode: 'walls', cat: 'wall:web', title: 'Zmień tło', sub: 'Zdjęcia i kolory', key: 'g:walls' });
    apps.push({ type: 'settings', title: 'Settings', mark: '⚙', key: 'settings' });
    out.push({ id: 'apps', name: 'APPS', items: apps });
    if (prefs.live) {
      var lv = recent.map(function (r) { return { type: 'recent', title: r.title, sub: r.sub, logo: r.logo, url: r.url, lang: r.lang, key: 'r:' + r.url }; });
      lv.push({ type: 'guide', mode: 'live', title: 'All channels', sub: 'Tamil · English', key: 'g:live' });
      out.push({ id: 'live', name: 'LIVE TV', items: lv });
      out.push({ id: 'movies', name: 'MOVIES', items: MOVIE_CATS.map(function (m) { return { type: 'guide', mode: 'movies', cat: m.cat, title: m.title, sub: m.sub, key: 'g:' + m.cat }; }) });
    }
    if (data.latest.length || cfg.jfUrl) {
      var jf = data.latest.map(function (x) { var y = {}; for (var k in x) y[k] = x[k]; y.type = 'card'; y.shelf = 'New on Jellyfin'; return y; });
      if (jf.length) jf.push({ type: 'sep' });
      JF_CATS.forEach(function (m) { jf.push({ type: 'guide', mode: 'jellyfin', cat: m.cat, title: m.title, sub: m.sub, key: 'g:jf:' + m.cat }); });
      out.push({ id: 'jellyfin', name: 'JELLYFIN', items: jf });
    }
    var cams = (cfg.cameras || []).map(function (x) { return { type: 'cam', id: x.id, cam: x, title: x.name, sub: x.ha ? 'Home Assistant' : 'RTSP', key: 'cam:' + x.id }; });
    out.push({ id: 'cams', name: 'KAMERY', items: cams.length ? cams : [{ type: 'ent', kind: 'info', page: 'kamery', title: 'Dodaj z telefonu', value: 'Dodaj kamerę', key: 'cam:info' }] });
    var h = data.ha;
    if (prefs.ha && h) {
      var home = [];
      h.values.forEach(function (v) { home.push({ type: 'ent', id: v.id, kind: v.kind, on: v.on, title: v.label, value: v.value + (v.unit ? (v.unit === '%' ? '' : ' ') + v.unit : ''), key: 'ha:' + v.id }); });
      if (!home.length) home.push({ type: 'ent', kind: 'info', title: 'Dodaj z telefonu', value: 'Wybierz encje', key: 'ha:info' });
      if (h.control) {
        home.push({ type: 'power', title: h.control.on ? 'AC on' : 'AC off', sub: h.control.name, on: h.control.on, key: 'ha:power' });
        if (h.control.target != null) home.push({ type: 'setpoint', title: h.control.target + '°', sub: 'Set point', key: 'ha:set' });
        if (h.control.now != null) home.push({ type: 'reading', title: h.control.now + '°', sub: 'Room now', key: 'ha:now' });
      }
      out.push({ id: 'home', name: 'HOME ASSISTANT', items: home });
    }
    return out;
  }

  function focusables() { return shelves[t] ? shelves[t].items.filter(function (i) { return i.type !== 'sep'; }) : []; }

  function rebuild() {
    var next = buildShelves();
    if (!changed('shelves', next) && shelves.length) return;
    var curShelf = shelves[t] && shelves[t].id, curKey = focusables()[c] && focusables()[c].key;
    shelves = next;
    var ti = 0;
    for (var i = 0; i < shelves.length; i++) if (shelves[i].id === curShelf) ti = i;
    t = ti;
    var f = focusables(), ci = 0;
    for (var j = 0; j < f.length; j++) if (f[j].key === curKey) ci = j;
    c = curShelf ? Math.min(ci || c, f.length - 1) : 0;
    renderShelf();
  }

  // Real app icons come from the TV itself; the text mark stays until one has loaded.
  var icons = {}; // url -> 1 loaded, 0 waiting, -1 none
  function iconUrl(x) {
    if (x.app) return API + '/icon/a/' + x.app;
    var known = APPS.filter(function (a) { return sameApp(a, x); })[0];
    return known ? API + '/icon/a/' + known.app : x.id ? API + '/icon/i/' + encodeURIComponent(x.id) : '';
  }
  function putIcon(tile, clip, x) {
    var u = iconUrl(x);
    if (preview || !u || icons[u] === -1) return;
    function show() { var i = el('div', 'ico'); bgUrl(i, u); clear(clip); clip.appendChild(i); if (x.action === 'pin' && appIndex(x) >= 0) clip.appendChild(el('div', 'pin', '✓')); if (x.action) clip.appendChild(el('div', 'lbl', x.title)); clip.style.backgroundColor = ''; tile.className += ' hasico'; }
    if (icons[u] === 1) return show();
    var im = new Image();
    im.onload = function () { icons[u] = 1; if (tile.parentNode) { show(); if (!overlay) drawFocus(); } };
    im.onerror = function () { icons[u] = -1; };
    icons[u] = 0; im.src = u;
  }

  function tileFor(it) {
    var d, clip;
    if (it.type === 'sep') return el('div', 'sep');
    if (it.type === 'app' || it.type === 'settings') {
      d = el('div', 'tile app' + (String(it.mark).length > 10 ? ' long' : '')); clip = el('div', 'clip', it.mark); d.appendChild(clip); d.appendChild(el('div', 'under', it.title)); if (it.type === 'app') putIcon(d, clip, it); return d;
    }
    if (it.type === 'input') {
      d = el('div', 'tile inp'); clip = el('div', 'clip'); clip.appendChild(el('b', null, it.title));
      clip.appendChild(el('span', it.connected ? 'on' : '', it.connected === true ? 'CONNECTED' : it.connected === false ? 'FREE' : 'INPUT'));
      d.appendChild(clip); return d;
    }
    if (it.type === 'recent' || it.live) return channelTile(it);
    if (it.type === 'guide') {
      d = el('div', 'tile cat-tile'); clip = el('div', 'clip'); clip.appendChild(el('i')); clip.appendChild(el('b', null, it.title)); clip.appendChild(el('span', null, it.sub)); d.appendChild(clip); return d;
    }
    if (it.type === 'cam') return camTile(it);
    if (it.type === 'ent') {
      d = el('div', 'tile ctl ent' + (it.on ? ' hot' : '') + (it.value.length > 10 ? ' long' : '')); clip = el('div', 'clip');
      clip.appendChild(el('b', null, it.value)); clip.appendChild(el('span', null, it.title));
      if (it.kind === 'toggle') clip.appendChild(el('u')); else if (it.kind === 'press') clip.appendChild(el('em', null, '▶'));
      d.appendChild(clip); return d;
    }
    if (it.type === 'power' || it.type === 'setpoint' || it.type === 'reading') {
      d = el('div', 'tile ctl' + (it.type === 'power' && it.on ? ' hot' : '')); clip = el('div', 'clip');
      clip.appendChild(el('b', null, it.title)); clip.appendChild(el('span', null, it.sub)); d.appendChild(clip);
      if (it.type === 'setpoint') d.appendChild(el('em', null, '◀▶'));
      return d;
    }
    d = el('div', 'tile'); clip = el('div', 'clip');
    bgUrl(clip, it.img || it.poster);
    if (it.css) clip.style.backgroundImage = it.css;
    else if (!it.img && !it.poster) clip.style.backgroundColor = 'hsl(' + hue(it.title) + ',35%,26%)';
    if (it.source) clip.appendChild(el('span', 'sub', it.source));
    clip.appendChild(el('div', 'lbl', it.title));
    if (it.action === 'pin' && appIndex(it) >= 0) clip.appendChild(el('div', 'pin', '✓'));
    if (it.pct) { var b = el('div', 'bar'); b.style.width = it.pct + '%'; clip.appendChild(b); }
    if (it.action === 'pin' || it.action === 'launch') putIcon(d, clip, it);
    d.appendChild(clip);
    return d;
  }

  function channelTile(it) {
    var d = el('div', 'tile'), clip = el('div', 'clip'), lg = el('div', 'logo');
    if (it.logo) bgUrl(lg, it.logo); else lg.textContent = initials(it.title);
    clip.appendChild(lg);
    clip.appendChild(el('span', 'chtag live', 'LIVE' + (it.res ? ' · ' + it.res : '')));
    clip.appendChild(el('div', 'chname', it.title));
    clip.appendChild(el('div', 'chsub', it.sub || ''));
    d.appendChild(clip);
    return d;
  }

  function renderShelf() {
    var tabs = clear($('tabs'));
    shelves.forEach(function (s, i) { tabs.appendChild(el('div', 'tab' + (i === t ? ' on' : ''), s.name)); });
    var track = clear($('track'));
    (shelves[t] ? shelves[t].items : []).forEach(function (it) { var n = tileFor(it); if (it.type !== 'sep') n.setAttribute('data-f', '1'); track.appendChild(n); });
    track.style.transform = ''; shift = 0;
    drawFocus();
  }

  var shift = 0;
  function drawFocus() {
    var tiles = $('track').querySelectorAll('[data-f]');
    if (current) current.className = current.className.replace(/ f\b/g, '');
    current = tiles[c] || null;
    if (current) {
      current.className += ' f';
      var x = current.offsetLeft, w = current.offsetWidth;
      if (x - shift > 1360) shift = x + w - 1700;
      else if (x < shift) shift = Math.max(0, x - 40);
      $('track').style.transform = shift ? 'translate3d(' + (-shift) + 'px,0,0)' : '';
    }
    hero(focusables()[c]);
  }

  // --- hero -------------------------------------------------------------------

  var backdropTimer = null;
  function hint(parts) {
    var h = clear($('hint'));
    for (var i = 0; i < parts.length; i += 2) { h.appendChild(el('b', null, parts[i])); h.appendChild(el('span', null, parts[i + 1])); }
  }

  function hero(it) {
    var kick = '', title = '', meta = '', pct = 0, img = '', keys = [];
    if (!it) { title = 'Welcome'; }
    else if (it.type === 'card') {
      kick = (it.source || '') + ' · ' + it.shelf; title = it.title;
      meta = [it.sub, it.left ? it.left + ' min left' : ''].filter(Boolean).join(' · ');
      pct = it.pct || 0; img = it.backdrop || it.img || it.poster;
      keys = ['OK', it.pct ? 'Resume' : 'Play'];
      if (it.forget) keys.push('HOLD OK', 'Remove from Continue');
    } else if (it.type === 'app') { kick = 'App'; title = it.title; meta = ''; keys = ['OK', 'Otwórz', 'PRZYTRZYMAJ OK', 'Przesuń lub usuń']; }
    else if (it.type === 'ent') { kick = it.page ? 'Kamery' : 'Home Assistant'; title = it.kind === 'info' ? it.value : it.title; meta = it.kind === 'info' ? 'Otwórz na telefonie: ' + $(it.page || 'encje').textContent + ' (kod: ' + $('code').textContent + ')' : it.value;
      keys = it.kind === 'toggle' ? ['OK', 'Przełącz'] : it.kind === 'press' ? ['OK', 'Uruchom'] : []; }
    else if (it.type === 'cam') { var mine = C && C.cam.id === it.id; kick = 'Kamera'; title = it.title; meta = mine ? 'Podgląd włączony' : ''; keys = mine ? ['OK', 'Pełny ekran', 'BACK', 'Zamknij podgląd'] : ['OK', 'Podgląd w rogu', 'PRZYTRZYMAJ OK', 'Pełny ekran']; }
    else if (it.type === 'settings') { kick = 'TV Home'; title = 'Settings'; meta = 'Phone setup · Home Assistant · Live TV · theme'; keys = ['OK', 'Open']; }
    else if (it.type === 'input') { kick = 'Input'; title = it.title; meta = (it.connected === true ? 'Something is connected' : it.connected === false ? 'Nothing connected' : 'Input') + ' · press SOURCE on the remote to switch'; }
    else if (it.type === 'recent') { kick = 'Live · ' + (it.sub || ''); title = it.title; meta = 'Watched recently'; keys = ['OK', 'Watch live']; }
    else if (it.type === 'guide') { kick = it.mode === 'walls' ? 'Wygląd' : it.mode === 'apps' ? 'Aplikacje' : it.mode === 'live' ? 'Live TV' : it.mode === 'jellyfin' ? 'Jellyfin' : 'Movies'; title = it.title; meta = it.sub; keys = ['OK', 'Open']; }
    else if (it.type === 'power') { kick = 'Home Assistant · ' + it.sub; title = it.title; meta = data.ha && data.ha.control ? 'Mode ' + data.ha.control.mode : ''; keys = ['OK', it.on ? 'Turn off' : 'Turn on']; }
    else if (it.type === 'setpoint') { kick = 'Home Assistant · ' + (data.ha.control.name); title = (editing != null ? editing : data.ha.control.target) + '°'; meta = 'Set point'; keys = editing != null ? ['◀ ▶', 'Change', 'OK', 'Save', 'BACK', 'Cancel'] : ['OK', 'Change']; }
    else if (it.type === 'reading') { kick = 'Home Assistant'; title = it.title; meta = it.sub; }
    $('kick').textContent = kick;
    $('title').textContent = title;
    $('title').className = 'title' + (title.length > 14 ? ' long' : '');
    $('meta').textContent = meta;
    $('prog').style.display = pct ? 'block' : 'none';
    $('progi').style.width = pct + '%';
    hint(keys);
    var h = hue(title);
    $('bg').style.background = prefs.theme === 'day'
      ? 'radial-gradient(1100px 800px at 78% 30%, hsl(' + h + ',60%,82%), transparent 75%)'
      : 'radial-gradient(1100px 800px at 78% 30%, hsl(' + h + ',45%,26%), transparent 75%)';
    // WHY: wait until focus settles before decoding a large image
    clearTimeout(backdropTimer);
    $('backdrop').className = '';
    if (img) backdropTimer = setTimeout(function () { var b = $('backdrop'); bgUrl(b, img); b.className = 'on'; }, 280);
  }

  // --- actions on the home screen -------------------------------------------

  function select() {
    var it = focusables()[c];
    if (!it) return;
    if (it.type === 'setpoint') {
      if (editing == null) { editing = data.ha.control.target; return hero(it); }
      var v = editing; editing = null; hero(it);
      if (preview) return toast('Preview: would set ' + v + '°');
      return api('/ha/action?do=temp&value=' + v).then(function () { toast('Set to ' + v + '°'); setTimeout(loadHa, 1500); }).catch(fail('Could not set'));
    }
    if (it.type === 'guide') return openBrowse(it.mode, it.cat);
    if (it.type === 'settings') return openOverlay('settings');
    if (it.type === 'input') return toast('Press SOURCE on the remote to switch inputs');
    if (it.type === 'reading' || (it.type === 'ent' && (it.kind === 'reading' || it.kind === 'info'))) return;
    if (it.type === 'cam') return C && C.cam.id === it.id ? camFull(true) : camSelect(it.cam);
    if (preview) return toast('Preview: on the TV this opens ' + it.title);
    if (it.type === 'ent') return api('/ha/entity?id=' + encodeURIComponent(it.id)).then(function () { toast('Wysłano: ' + it.title); setTimeout(loadHa, 700); setTimeout(loadHa, 9500); }).catch(fail(it.title));
    if (it.type === 'app') return api('/launch?' + (it.app ? 'app=' + it.app : 'id=' + encodeURIComponent(it.id) + '&name=' + encodeURIComponent(it.title))).catch(fail('Could not open ' + it.title));
    if (it.type === 'power') return api('/ha/action?do=' + (it.on ? 'off' : 'on')).then(function () { setTimeout(loadHa, 1500); }).catch(fail('Could not switch the AC'));
    if (it.type === 'recent') {
      return api('/live/find?lang=' + it.lang + '&url=' + encodeURIComponent(it.url)).then(function (card) { play(card, [card], 0); }).catch(fail('Channel unavailable'));
    }
    if (it.type === 'card') {
      if (it.action === 'open') return api('/open?key=' + encodeURIComponent(it.key)).catch(function (e) { toast('Could not open: ' + e.message); loadMedia(true); });
      if (it.action === 'browse') return openBrowse('series', 'series:' + it.key, it.title);
      return play(it, [it], 0);
    }
  }

  function camSelect(cam) { camOpen(cam, false); repaint(); }
  // Redraws the tiles so the one being watched is marked.
  function repaint() { var keep = c; renderShelf(); c = keep; drawFocus(); }

  function longPress() {
    var it = focusables()[c];
    if (it && it.type === 'cam') return C && C.cam.id === it.id ? camFull(true) : camOpen(it.cam, true);
    if (!it || !(it.type === 'app' || (it.type === 'card' && it.forget))) return select();
    $('menutitle').textContent = it.title;
    menuFor = it;
    var box = clear($('menubtns'));
    (it.type === 'app' ? [['left', '◀ W lewo'], ['right', 'W prawo ▶'], ['unpin', 'Usuń z ekranu'], ['cancel', 'Anuluj']] : [['forget', 'Remove from Continue watching'], ['cancel', 'Cancel']])
      .forEach(function (m) { var b = el('div', null, m[1]); b.setAttribute('data-act', m[0]); box.appendChild(b); });
    openOverlay('menu');
  }

  // Keeps the menu open while moving, so an app can go several places at once.
  function moveApp(it, dir) {
    var l = myApps().slice(), i = appIndex(it), j = i + dir;
    if (i < 0 || j < 0 || j >= l.length) return;
    var x = l[i]; l[i] = l[j]; l[j] = x;
    saveApps(l); rebuild(); paintMenu();
  }

  // --- channel guide and browse -------------------------------------------

  var B = null;

  function openBrowse(mode, catId, label) {
    B = { mode: mode, cats: [], ci: 0, sel: -1, items: [], area: 'grid', gi: 0, top: 0, total: 0, done: true, poll: null, req: 0, auto: mode === 'walls' || mode === 'apps' };
    $('btitle').textContent = mode === 'walls' ? 'Tło ekranu' : mode === 'apps' ? 'Wszystkie aplikacje' : mode === 'live' ? 'Live TV' : mode === 'movies' ? 'Movies' : mode === 'jellyfin' ? 'Jellyfin' : label || 'Episodes';
    $('bsub').textContent = mode === 'live' ? 'Free Tamil & English channels · only channels that answer' : mode === 'movies' ? 'Movie channels and free classics' : mode === 'jellyfin' ? 'Your library on the NAS' : mode === 'apps' ? 'Z lewej wybierz „Dodaj lub usuń”, aby ułożyć ekran główny' : mode === 'walls' ? 'Własne zdjęcia dodasz z telefonu: ' + ($('photos').textContent || '') : '';
    clear($('bkeys'));
    [['OK', mode === 'walls' ? 'Ustaw' : mode === 'apps' ? 'Otwórz / dodaj' : 'Watch'], ['◀', 'Categories'], ['BACK', 'Home']].forEach(function (k) { $('bkeys').appendChild(el('b', null, k[0])); $('bkeys').appendChild(document.createTextNode(k[1])); });
    openOverlay('browse');
    if (mode === 'series') { B.cats = [{ id: catId, name: label || 'Episodes', count: '' }]; renderCats(); return pickCat(0); }
    if (mode === 'walls' || mode === 'apps' || mode === 'movies' || mode === 'jellyfin') {
      B.cats = (mode === 'walls' ? WALL_CATS : mode === 'apps' ? APP_CATS : mode === 'movies' ? MOVIE_CATS : JF_CATS).map(function (m) { return { id: m.cat, name: m.title, count: '' }; });
      renderCats();
      return pickCat(Math.max(0, indexOfCat(catId)));
    }
    B.cats = [{ id: 'recent', name: 'Recent', count: recent.length }];
    renderCats(); pickCat(0);
    if (preview) {
      B.cats = B.cats.concat([{ sec: 'TAMIL' }, { id: 'live:tam:*', name: 'All Tamil', count: 81 }, { id: 'live:tam:News', name: 'News', count: 15 }, { sec: 'ENGLISH' }, { id: 'live:eng:News', name: 'News', count: 120 }]);
      return renderCats();
    }
    api('/live/categories').then(function (cats) {
      if (!B || B.mode !== 'live') return;
      var lang = '';
      cats.forEach(function (k) {
        if (k.lang !== lang) { lang = k.lang; B.cats.push({ sec: lang.toUpperCase() }); }
        B.cats.push({ id: 'live:' + k.id, name: k.name, count: k.count });
      });
      renderCats();
    }).catch(fail('Channel list unavailable'));
  }

  function indexOfCat(id) { for (var i = 0; i < B.cats.length; i++) if (B.cats[i].id === id) return i; return -1; }

  function renderCats() {
    var box = clear($('cats')), inner = el('div', 'in');
    B.cats.forEach(function (k, i) {
      if (k.sec) return inner.appendChild(el('div', 'cat sec', k.sec));
      var row = el('div', 'cat' + (i === B.sel ? ' sel' : '') + (B.area === 'cats' && i === B.ci ? ' f' : ''));
      row.appendChild(el('span', null, k.name)); row.appendChild(el('span', null, k.count === '' ? '' : String(k.count)));
      inner.appendChild(row);
    });
    box.appendChild(inner);
    var y = Math.max(0, B.ci * 52 - 600);
    inner.style.transform = y ? 'translateY(' + (-y) + 'px)' : '';
  }

  var SAMPLE_CH = ['Kaveri News', 'Chennai Live', 'Marina Music', 'World Desk', 'Thamizh Kids', 'Global Now', 'Wild Planet', 'Retro Movies', 'Kids Planet', 'Docu Channel'];

  function pickCat(i) {
    if (!B.cats[i] || B.cats[i].sec) return;
    B.sel = i; B.ci = i; B.items = []; B.gi = 0; B.top = 0; B.done = true;
    clearTimeout(B.poll);
    var req = ++B.req, cat = B.cats[i].id;
    renderCats(); renderGrid();
    if (cat === 'recent') { B.items = recent.map(function (r) { return { type: 'recent', title: r.title, sub: r.sub, logo: r.logo, url: r.url, lang: r.lang, live: true }; }); return renderGrid(); }
    if (cat === 'wall:grad') { B.more = null; B.items = GRADS.map(function (g) { return { title: g.title, css: g.css, action: 'wall', wall: g.id === 'none' ? null : { src: 'grad', id: g.id } }; }); return renderGrid(); }
    if (preview && cat.indexOf('wall:') === 0) return renderGrid();
    if (preview && cat.indexOf('apps') === 0) { B.items = ['Disney+', 'Netflix', 'Prime Video', 'SkyShowtime', 'YouTube'].map(function (n) { return { key: n, id: n, title: n, action: cat === 'apps' ? 'launch' : 'pin' }; }); return renderGrid(); }
    if (preview) { B.items = SAMPLE_CH.map(function (n) { return { key: n, title: n, sub: 'Sample', live: cat.indexOf('live:') === 0, action: 'play' }; }); return renderGrid(); }
    var loading = false;
    function fetchPage(start) {
      loading = true;
      api('/browse?cat=' + encodeURIComponent(cat === 'apps:pick' ? 'apps' : cat) + '&start=' + start).then(function (r) {
        loading = false;
        if (!B || req !== B.req) return;
        if (cat.indexOf('live:') === 0) {
          B.items = r.items; B.done = r.done; B.total = r.total;
          $('bsub').textContent = r.done ? r.items.length + ' of ' + r.total + ' channels answering' : 'Checking channels… ' + r.checked + ' of ' + r.total;
          if (!r.done) B.poll = setTimeout(function () { fetchPage(0); }, 2000);
        } else {
          B.items = B.items.concat(r.items); B.total = r.total;
          if (cat === 'apps:pick') {
            B.items = B.items.map(function (x) { return { id: x.id, title: x.title, action: 'pin' }; });
            // The list may leave out built-in apps, so the known and pinned ones are always offered.
            APPS.concat(myApps()).forEach(function (a) { if (!B.items.some(function (x) { return sameApp(x, a); })) B.items.push({ id: a.id, title: a.title, action: 'pin' }); });
            B.total = B.items.length;
          }
          if (B.auto && B.items.length) { B.auto = false; B.area = 'grid'; renderCats(); }
        }
        renderGrid();
      }).catch(function (e) { loading = false; if (B && B.items.length) return; if (B && req === B.req) { B.err = e.message; renderGrid(); } });
    }
    B.more = function () { if (!loading && cat.indexOf('live:') !== 0 && B.items.length < B.total) fetchPage(B.items.length); };
    fetchPage(0);
  }

  var COLS = 5, CELL_W = 270, CELL_H = 162, ROWS = 5;
  function renderGrid() {
    var g = clear($('grid'));
    if (!B.items.length) {
      g.appendChild(el('div', 'empty', B.err ? 'Could not load: ' + B.err : B.done ? 'Nothing here yet.' : 'Checking which channels answer…'));
      B.err = null;
      // WHY: an empty grid has nothing to focus, so the remote would seem dead
      if (B.area === 'grid') { B.area = 'cats'; B.ci = B.sel; renderCats(); }
      return;
    }
    B.gi = Math.min(B.gi, B.items.length - 1);
    var row = Math.floor(B.gi / COLS);
    if (row < B.top) B.top = row; else if (row >= B.top + ROWS) B.top = row - ROWS + 1;
    for (var i = B.top * COLS; i < Math.min(B.items.length, (B.top + ROWS) * COLS); i++) {
      var it = B.items[i], n = it.live || it.type === 'recent' ? channelTile(it) : tileFor(it);
      n.style.left = ((i % COLS) * CELL_W + 14) + 'px';
      n.style.top = ((Math.floor(i / COLS) - B.top) * CELL_H + 14) + 'px';
      if (B.area === 'grid' && i === B.gi) n.className += ' f';
      g.appendChild(n);
    }
    if (B.more && B.gi > B.items.length - COLS * 2) B.more();
  }

  function browseKey(k) {
    B.auto = false;
    if (B.area === 'cats') {
      if (k === 38 || k === 40) { var i = B.ci + (k === 40 ? 1 : -1); while (B.cats[i] && B.cats[i].sec) i += (k === 40 ? 1 : -1); if (B.cats[i]) { B.ci = i; renderCats(); } }
      else if (k === 13 || k === 39) { if (B.ci !== B.sel) pickCat(B.ci); if (B.items.length) { B.area = 'grid'; renderCats(); renderGrid(); } }
      return;
    }
    if (k === 37) { if (B.gi % COLS === 0) { B.area = 'cats'; B.ci = B.sel; renderCats(); } else B.gi--; }
    else if (k === 39) B.gi = Math.min(B.items.length - 1, B.gi + 1);
    else if (k === 38) B.gi = Math.max(0, B.gi - COLS);
    else if (k === 40) B.gi = Math.min(B.items.length - 1, B.gi + COLS);
    else if (k === 13) {
      var it = B.items[B.gi];
      if (!it) return;
      if (it.action === 'browse') return openBrowse('series', 'series:' + it.key, it.title);
      if (it.action === 'wall') return setWall(it.wall);
      if (it.action === 'pin') { togglePin(it); return renderGrid(); }
      if (it.action === 'launch') return api('/open?key=' + encodeURIComponent(it.key)).catch(fail('Could not open ' + it.title));
      return play(it, B.items, B.gi);
    }
    renderGrid();
  }

  // --- player ---------------------------------------------------------------

  var P = null;
  var V = function () { return $('video'); };

  function play(item, list, index) {
    if (preview) return toast('Preview: plays on the TV');
    if (item.type === 'recent' && !item.key) {
      return api('/live/find?lang=' + item.lang + '&url=' + encodeURIComponent(item.url)).then(function (card) { play(card, list, index); }).catch(fail('Channel unavailable'));
    }
    stopPlayback(true); camStop();
    P = { item: item, list: list, index: index, session: null, started: false };
    openOverlay('player');
    banner(item, 'Loading…');
    api('/play?key=' + encodeURIComponent(item.key)).then(function (r) {
      if (!P || P.item !== item) return;
      P.live = r.live; P.session = r.session || null; P.lang = r.lang; P.url = r.url;
      if (r.title) item.title = r.title;
      banner(item, r.live ? r.sub : '');
      var v = V();
      v.src = r.url;
      if (r.start) v.addEventListener('loadedmetadata', function once() { v.removeEventListener('loadedmetadata', once); try { v.currentTime = r.start; } catch (e) { /* seek later */ } });
      v.play();
      P.watchdog = setTimeout(function () { if (P && !P.started) playFailed(); }, 15000);
      if (P.session) P.report = setInterval(function () { report('progress'); }, 30000);
    }).catch(function (e) { playFailed(e.message); });
  }

  function banner(item, sub) {
    $('ptitle').textContent = item.title || '';
    $('psub').textContent = sub || item.sub || '';
    var lg = clear($('plogo')); lg.style.backgroundImage = '';
    if (item.logo) bgUrl(lg, item.logo); else lg.textContent = initials(item.title);
    var keys = clear($('pkeys'));
    var parts = P && P.live === false ? [['OK', 'Pause'], ['◀ ▶', 'Seek'], ['BACK', 'Stop']] : [['▲▼', 'Channel'], ['BACK', 'Home']];
    parts.forEach(function (p) { keys.appendChild(el('b', null, p[0])); keys.appendChild(document.createTextNode(p[1])); });
    $('pbar').style.display = P && P.live === false ? 'block' : 'none';
    $('pmsg').textContent = '';
    showBanner();
  }

  function showBanner() {
    $('banner').className = 'banner';
    clearTimeout(showBanner.h);
    showBanner.h = setTimeout(function () { if (P && P.started) $('banner').className = 'banner hide'; }, 4000);
  }

  function playFailed(msg) {
    if (!P) return;
    if (P.live !== false && P.item.key) {
      api('/dead?key=' + encodeURIComponent(P.item.key)).catch(function () {});
      recent = recent.filter(function (r) { return r.url !== P.url; }); save('tvhome.recent', recent);
    }
    $('pmsg').textContent = P.live === false ? 'Could not play this. ' + (msg || '') : "This channel isn't available right now. Press ▲ or ▼ for another.";
    showBanner();
  }

  function report(event) {
    if (!P || !P.session) return;
    var v = V();
    api('/report?key=' + encodeURIComponent(P.session) + '&event=' + event + '&pos=' + Math.floor(v.currentTime || 0) + '&paused=' + (v.paused ? 1 : 0)).catch(function () {});
  }

  function stopPlayback(keepOverlay) {
    if (!P) return;
    report('stop');
    clearTimeout(P.watchdog); clearInterval(P.report);
    var v = V();
    try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) { /* already stopped */ }
    P = null;
    if (!keepOverlay) { closeOverlay(); loadMedia(true); }
  }

  function surf(dir) {
    if (!P || !P.list || P.list.length < 2) return;
    var i = (P.index + dir + P.list.length) % P.list.length;
    var list = P.list;
    play(list[i], list, i);
  }

  function playerKey(k) {
    showBanner();
    var v = V();
    if (k === 10009 || k === 27 || k === 8 || k === 413) return stopPlayback();
    if (P && P.live === false) {
      if (k === 13 || k === 10252 || k === 415 || k === 19) { if (v.paused) v.play(); else v.pause(); }
      else if (k === 37 || k === 412) v.currentTime = Math.max(0, v.currentTime - 10);
      else if (k === 39 || k === 417) v.currentTime = v.currentTime + 30;
      return;
    }
    if (k === 38 || k === 427) surf(-1);
    else if (k === 40 || k === 428) surf(1);
  }

  (function wireVideo() {
    var v = V();
    v.addEventListener('playing', function () {
      if (!P) return;
      P.started = true; clearTimeout(P.watchdog); $('pmsg').textContent = '';
      showBanner();
      if (P.live !== false && P.url) {
        var it = P.item;
        recent = [{ title: it.title, sub: it.sub, logo: it.logo || '', url: P.url, lang: P.lang }].concat(recent.filter(function (r) { return r.url !== P.url; })).slice(0, 8);
        save('tvhome.recent', recent);
      }
    });
    v.addEventListener('error', function () { if (P) playFailed(); });
    v.addEventListener('timeupdate', function () { if (P && P.live === false && v.duration) $('pbari').style.width = (v.currentTime / v.duration * 100) + '%'; });
    v.addEventListener('ended', function () { stopPlayback(); });
  })();

  // --- cameras: a small window over the home screen, or the whole screen ------

  var C = null, camSeq = 0;

  function camTile(it) {
    var d = el('div', 'tile camt' + (C && C.cam.id === it.id ? ' hot' : '')), clip = el('div', 'clip');
    var s = svg('svg', { viewBox: '0 0 44 44' }, clip);
    svg('rect', { x: 3, y: 12, width: 27, height: 20, rx: 4, fill: 'none', stroke: 'currentColor', 'stroke-width': 3 }, s);
    svg('path', { d: 'M30 20 L41 14 L41 30 L30 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 3, 'stroke-linejoin': 'round' }, s);
    clip.appendChild(el('b', null, it.title)); clip.appendChild(el('span', null, it.sub)); d.appendChild(clip);
    return d;
  }

  function camPaint() {
    $('cam').className = C ? (C.full ? 'full' : 'pip') + (C.cam.ha ? ' i' : ' v') : '';
    var on = C && !C.full ? ' pip' : '';
    document.body.className = document.body.className.replace(/ pip\b/g, '') + on;
    clearTimeout(camPaint.h);
    if (C && C.full) camPaint.h = setTimeout(function () { if (C && C.full && !$('camm').textContent) $('cam').className += ' quiet'; }, 4000);
  }

  function camStop() {
    if (!C) return;
    var x = C, v = $('camv');
    C = null; camSeq++;
    clearInterval(x.timer); clearTimeout(x.retry);
    if (x.reader) try { x.reader.cancel().catch(function () {}); } catch (e) { /* already over */ }
    try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) { /* nothing playing */ }
    if (x.src) URL.revokeObjectURL(x.src);
    $('cami').removeAttribute('src'); $('camm').textContent = '';
    camPaint();
  }

  function camOpen(cam, full) {
    if (preview) return toast('Podgląd: na TV otworzy się ' + cam.name);
    camStop();
    C = { cam: cam, full: !!full, tries: 0 };
    overlay = full ? 'cam' : null;
    $('camn').textContent = cam.name;
    camPaint(); camConnect(); if (!full) drawFocus();
  }

  // Cameras drop out now and then; try again a few times before giving up.
  function camLost(x, msg) {
    if (C !== x) return;
    clearInterval(x.timer);
    if (x.tries++ < 3) { $('camm').textContent = 'Łączę ponownie…'; x.retry = setTimeout(function () { if (C === x) camConnect(); }, 2500); }
    else $('camm').textContent = msg;
  }

  function camConnect() {
    var x = C, my = ++camSeq, v = $('camv');
    $('camm').textContent = x.tries ? 'Łączę ponownie…' : 'Łączę z kamerą…';
    if (x.cam.ha) {
      var im = $('cami');
      im.onload = function () { if (C === x) $('camm').textContent = ''; };
      im.onerror = function () { camLost(x, 'Home Assistant nie udostępnił obrazu tej kamery'); };
      im.src = API + '/camha/' + encodeURIComponent(x.cam.id) + '?t=' + my;
      return;
    }
    fetch(API + '/cam/live?id=' + encodeURIComponent(x.cam.id), { headers: { 'X-TVHome': '1' }, cache: 'no-store' }).then(function (r) {
      if (!r.ok) return r.json().then(function (j) { throw new Error(j.error || 'błąd ' + r.status); });
      var reader = r.body.getReader(), type = 'video/mp4; codecs="' + r.headers.get('X-Codec') + '"';
      if (C !== x || my !== camSeq) { reader.cancel(); return; }
      if (!window.MediaSource || !MediaSource.isTypeSupported(type)) { reader.cancel(); x.tries = 9; throw new Error('telewizor nie obsługuje formatu tej kamery (' + type + ')'); }
      x.reader = reader;
      camFeed(x, my, reader, type, v);
    }).catch(function (e) { if (my === camSeq) camLost(x, 'Nie udało się: ' + e.message); });
  }

  function camFeed(x, my, reader, type, v) {
    var ms = new MediaSource(), queue = [], bytes = 0, sb = null, lastT = -1, still = 0, over = false;
    if (x.src) URL.revokeObjectURL(x.src);
    x.src = URL.createObjectURL(ms);
    v.src = x.src;
    function lost(msg) { if (over) return; over = true; try { reader.cancel().catch(function () {}); } catch (e) { /* closed */ } if (my === camSeq) camLost(x, msg); }
    function feed() {
      if (over || !sb || sb.updating || ms.readyState !== 'open') return;
      try {
        var b = sb.buffered;
        // Keep the TV's buffer small: drop what was watched long ago.
        if (b.length && v.currentTime - b.start(0) > 20) return sb.remove(0, v.currentTime - 8);
        if (queue.length) { var q = queue.shift(); bytes -= q.length; sb.appendBuffer(q); }
      } catch (e) { lost('Błąd odtwarzania obrazu'); }
    }
    ms.addEventListener('sourceopen', function () {
      if (sb || my !== camSeq) return;
      try { sb = ms.addSourceBuffer(type); } catch (e) { return lost('Telewizor nie obsługuje obrazu tej kamery'); }
      sb.addEventListener('updateend', feed);
      (function read() {
        reader.read().then(function (r) {
          if (my !== camSeq || over) return;
          if (r.done) return lost('Kamera przerwała połączenie');
          queue.push(r.value); bytes += r.value.length;
          if (bytes > 8000000) return lost('Telewizor nie nadąża z obrazem. Użyj strumienia dodatkowego (substream) kamery.');
          feed(); read();
        }).catch(function () { lost('Połączenie z kamerą przerwane'); });
      })();
    });
    v.onerror = function () { if (my === camSeq) lost('Błąd odtwarzania obrazu'); };
    clearInterval(x.timer);
    x.timer = setInterval(function () {
      if (my !== camSeq || !v.buffered.length) return;
      var end = v.buffered.end(v.buffered.length - 1), start = v.buffered.start(v.buffered.length - 1);
      if (v.currentTime < start || end - v.currentTime > 3) v.currentTime = Math.max(start, end - .4); // stay live
      if (v.paused) { var p = v.play(); if (p && p.catch) p.catch(function () {}); }
      if (v.currentTime !== lastT) { lastT = v.currentTime; still = 0; if (v.currentTime > start) { $('camm').textContent = ''; x.tries = 0; } }
      else if (++still > 20) lost('Obraz z kamery się zatrzymał');
    }, 500);
  }

  function camFull(on) {
    C.full = on; overlay = on ? 'cam' : null; camPaint();
    if (on) return;
    rebuild();
    if (shelves[t] && shelves[t].id === 'cams') focusables().forEach(function (x, i) { if (x.id === C.cam.id) c = i; });
    repaint();
  }
  function camKey(k) {
    if (k === 10009 || k === 27 || k === 8 || k === 13) return camFull(false);
    if (k === 413) { overlay = null; camStop(); return renderShelf(); }
    var l = cfg.cameras || [], d = k === 39 || k === 40 || k === 428 ? 1 : k === 37 || k === 38 || k === 427 ? -1 : 0;
    if (!d || l.length < 2) return camPaint();
    for (var i = 0; i < l.length; i++) if (l[i].id === C.cam.id) return camOpen(l[(i + d + l.length) % l.length], true);
  }

  // --- overlays: settings, menu -------------------------------------------

  var overlay = null, sw = 0, menuFor = null;

  function openOverlay(id) {
    ['browse', 'player', 'settings', 'menu'].forEach(function (o) { $(o).className = $(o).className.replace(/ on\b/g, ''); });
    overlay = id; sw = 0;
    $(id).className += ' on';
    if (id === 'settings') { paintSwitches(); diag(); }
    if (id === 'menu') paintMenu();
  }

  function closeOverlay() {
    if (overlay) $(overlay).className = $(overlay).className.replace(/ on\b/g, '');
    if (overlay === 'browse' && B) { clearTimeout(B.poll); B = null; }
    overlay = null;
    rebuild(); drawFocus();
  }

  function paintSwitches() {
    $('v-ha').textContent = prefs.ha ? 'On' : 'Off';
    $('v-notices').textContent = prefs.notices ? 'On' : 'Off';
    $('v-feed').textContent = prefs.feed ? 'On' : 'Off';
    $('v-live').textContent = prefs.live ? 'On' : 'Off';
    $('v-theme').textContent = prefs.theme === 'day' ? 'Day' : 'Night';
    var b = $('switches').children;
    for (var i = 0; i < b.length; i++) b[i].className = i === sw ? 'f' : '';
  }

  function diag() {
    var screen = 'Screen ' + window.innerWidth + '×' + window.innerHeight + (window.devicePixelRatio && window.devicePixelRatio !== 1 ? ' @' + window.devicePixelRatio + 'x' : '');
    $('diag').textContent = screen;
    if (preview) return;
    api('/diag').then(function (d) {
      var feed = Object.keys(d.feed).map(function (k) { return k.split(' ')[0] + ': ' + d.feed[k]; }).join(' · ');
      $('diag').textContent = screen + ' · icons ' + d.icons + (d.iconError ? ' (' + d.iconError + ')' : '') + ' · Samsung feed ' + (feed || 'not asked yet');
    }).catch(function () {});
  }

  function paintMenu() { var b = $('menubtns').children; for (var i = 0; i < b.length; i++) b[i].className = i === sw ? 'f' : ''; }

  function syncSwitches() { if (!preview) api('/switches?feed=' + (prefs.feed ? 1 : 0) + '&ha=' + (prefs.ha ? 1 : 0)).then(function () { loadMedia(true); loadHa(); }).catch(function () {}); }

  function settingsKey(k) {
    var b = $('switches').children;
    if (k === 37) sw = Math.max(0, sw - 1);
    else if (k === 39) sw = Math.min(b.length - 1, sw + 1);
    else if (k === 13) {
      var act = b[sw].getAttribute('data-act'), key = b[sw].getAttribute('data-key');
      if (act === 'close') return closeOverlay();
      if (act === 'theme') { prefs.theme = prefs.theme === 'day' ? 'night' : 'day'; look(); lastMin = -1; tick(); }
      if (act === 'wall') return openBrowse('walls', 'wall:web');
      if (act === 'toggle') { prefs[key] = !prefs[key]; if (key === 'ha' || key === 'feed') syncSwitches(); if (key === 'ha') loadHa(); }
      save('tvhome.prefs', prefs);
    }
    paintSwitches();
  }

  function menuKey(k) {
    var b = $('menubtns').children;
    if (k === 37) sw = Math.max(0, sw - 1); else if (k === 39) sw = Math.min(b.length - 1, sw + 1);
    else if (k === 13) {
      var act = b[sw].getAttribute('data-act'), it = menuFor;
      if (act === 'left' || act === 'right') return moveApp(it, act === 'left' ? -1 : 1);
      if (act === 'unpin') togglePin(it);
      closeOverlay();
      if (act === 'forget' && it) {
        if (preview) return toast('Preview: would remove ' + it.title);
        return api('/forget?key=' + encodeURIComponent(it.key)).then(function () { toast('Removed from Continue watching'); loadMedia(true); }).catch(fail('Could not remove'));
      }
      return;
    }
    paintMenu();
  }

  // --- the remote -----------------------------------------------------------

  function homeKey(k) {
    if (editing != null) {
      var ctl = data.ha.control;
      if (k === 37) editing = Math.max(ctl.min, editing - ctl.step);
      else if (k === 39) editing = Math.min(ctl.max, editing + ctl.step);
      else if (k === 10009 || k === 27 || k === 8) editing = null;
      else if (k === 13) return select();
      return hero(focusables()[c]);
    }
    if (k === 37) c = Math.max(0, c - 1);
    else if (k === 39) c = Math.min(focusables().length - 1, c + 1);
    else if (k === 38 || k === 40) {
      if (!shelves.length) return;
      mem[shelves[t].id] = c;
      t = (t + (k === 40 ? 1 : -1) + shelves.length) % shelves.length;
      c = Math.min(mem[shelves[t].id] || 0, focusables().length - 1);
      return renderShelf();
    }
    else if ((k === 10009 || k === 27 || k === 8 || k === 413) && C) { camStop(); return repaint(); }
    else if (k === 10009 || k === 27 || k === 8) { t = 0; c = 0; return renderShelf(); }
    else return;
    drawFocus();
  }

  var enterDown = false, longTimer = null, longFired = false;
  document.addEventListener('keydown', function (e) {
    var k = e.keyCode;
    if (k === 83 && !overlay) { openOverlay('settings'); return e.preventDefault(); } // S on a keyboard; on the remote it's the Settings tile in APPS
    if (k === 13 && !overlay && editing == null) {
      // WHY: press-and-hold OK opens "remove"; a short press acts on key up
      if (!enterDown) { enterDown = true; longFired = false; longTimer = setTimeout(function () { longFired = true; longPress(); }, 650); }
      return e.preventDefault();
    }
    if (overlay === 'cam') camKey(k);
    else if (overlay === 'player') playerKey(k);
    else if (overlay === 'browse') { if (k === 10009 || k === 27 || k === 8) closeOverlay(); else browseKey(k); }
    else if (overlay === 'settings') { if (k === 10009 || k === 27 || k === 8) closeOverlay(); else settingsKey(k); }
    else if (overlay === 'menu') { if (k === 10009 || k === 27 || k === 8) closeOverlay(); else menuKey(k); }
    else homeKey(k);
    if ([37, 38, 39, 40, 13, 8, 27, 10009].indexOf(k) >= 0) e.preventDefault();
  });
  document.addEventListener('keyup', function (e) {
    if (e.keyCode !== 13 || !enterDown) return;
    enterDown = false; clearTimeout(longTimer);
    if (!longFired) select();
  });

  // --- start-up and config sync ---------------------------------------------

  function applyConfig(s) { cfg = s.config || {}; if (C && !(cfg.cameras || []).some(function (x) { return x.id === C.cam.id; })) { if (overlay === 'cam') overlay = null; camStop(); } cfgVersion = s.version || 0; weather(); loadHa(); loadMedia(true); loadInputs(); }

  function pollConfig() {
    api('/config').then(function (j) {
      if (j.version > cfgVersion) { save('tvhome.config', j); applyConfig(j); toast('Settings received from your phone'); }
    }).catch(function () { /* service restarting */ });
  }

  function every(ms, fn) { setInterval(function () { if (!document.hidden && overlay !== 'player') fn(); }, ms); }

  function start() {
    var stored = load('tvhome.config', null) || { version: 0, config: {} };
    api('/ping').then(function (info) {
      $('phone').textContent = info.ip ? 'http://' + info.ip + ':' + info.port + '/setup' : 'TV address not found';
      $('kamery').textContent = info.ip ? 'http://' + info.ip + ':' + info.port + '/kamery' : 'TV address not found';
      $('encje').textContent = info.ip ? 'http://' + info.ip + ':' + info.port + '/encje' : 'TV address not found';
      $('photos').textContent = info.ip ? 'http://' + info.ip + ':' + info.port + '/photos' : 'TV address not found';
      $('code').textContent = info.code.slice(0, 3) + ' ' + info.code.slice(3);
      var restore = stored.version > info.version ? api('/config', JSON.stringify(stored)) : Promise.resolve();
      return restore.then(function () { return api('/switches?feed=' + (prefs.feed ? 1 : 0) + '&ha=' + (prefs.ha ? 1 : 0)); }).then(function () {
        applyConfig(stored.version >= info.version ? stored : { version: 0, config: {} });
        pollConfig();
        every(5000, pollConfig);
      });
    }).catch(function () {
      if (location.port === '8081') {
        // On the TV: the service should be there; sample data would only mislead.
        $('kick').textContent = 'TV Home';
        $('title').textContent = 'Starting up';
        $('meta').textContent = "The launcher's service isn't answering. If this stays, unplug the TV for 15 seconds and open Home again.";
        return setTimeout(start, 5000);
      }
      preview = true;
      $('mode').textContent = 'PREVIEW · SAMPLE DATA · PRESS S FOR SETTINGS';
      $('phone').textContent = 'shown on the TV';
      applyConfig(stored);
    });
    if (start.once) return; // retries must not stack up the timers below
    start.once = true;
    every(60000, loadHa);
    every(10000, function () { if (!overlay && shelves[t] && shelves[t].id === 'home') loadHa(); });
    every(120000, function () { loadMedia(false); });
    every(60000, loadInputs);
    every(1800000, weather);
    document.addEventListener('visibilitychange', function () {
      // Another app took the screen: free the TV's only video decoder.
      if (document.hidden && C) { if (overlay === 'cam') overlay = null; camStop(); renderShelf(); }
      if (!document.hidden) { lastMin = -1; tick(); loadHa(); loadMedia(true); } });
  }

  // WHY: on a computer the window is not 1920x1080, so scale the stage to fit
  function fit() {
    var s = Math.min(window.innerWidth / 1920, window.innerHeight / 1080), tf = s !== 1 ? 'scale(' + s + ')' : '';
    $('stage').style.transform = tf;
    $('playerui').style.transform = tf;
  }
  window.addEventListener('resize', fit);

  look();
  fit(); tick(); setInterval(tick, 5000); rebuild(); start();
})();
