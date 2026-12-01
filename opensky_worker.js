/**
 * Cloudflare Worker — Proxy para Falcon Tracker
 * Formato: Service Worker (compatible con el uploader drag-and-drop de Cloudflare)
 *
 * Variables de entorno (Settings → Variables del Worker):
 *   OPENSKY_CLIENT_ID     — client_id de tu cuenta OpenSky
 *   OPENSKY_CLIENT_SECRET — client_secret de tu cuenta OpenSky
 *
 * Rutas:
 *   GET /live?icao24=340187,340188,...   → datos en vivo (OpenSky State Vectors)
 *   GET /flights?icao24=X&begin=T&end=T → histórico de OpenSky
 *
 * Cómo desplegar:
 *  1. Workers & Pages → Create → Create Worker → Edit code
 *  2. Pega este código → Deploy
 *  3. Settings → Variables → añade OPENSKY_CLIENT_ID y OPENSKY_CLIENT_SECRET
 *     (crea las credenciales en opensky-network.org → Account → Client Credentials)
 *  4. Copia la URL del Worker y pégala en el Falcon Tracker (pestaña Config)
 */

// Token OAuth2 en caché (vive mientras el Worker esté caliente, ~minutos)
var cachedToken = null;
var tokenExpiry  = 0;

addEventListener('fetch', function(event) {
  event.respondWith(handleRequest(event.request));
});

async function handleRequest(request) {
  // CORS preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (request.method !== 'GET') {
    return jsonResponse({ error: 'Solo GET' }, 405);
  }

  var url = new URL(request.url);

  // ── /live — datos en vivo ─────────────────────────────────────────
  if (url.pathname === '/live') {
    var icaosParam = url.searchParams.get('icao24');
    if (!icaosParam) return jsonResponse({ error: 'Falta parámetro icao24' }, 400);

    var icaoList = icaosParam.split(',')
      .map(function(s) { return s.trim().toLowerCase(); })
      .filter(Boolean);

    var osLiveUrl = 'https://opensky-network.org/api/states/all?'
      + icaoList.map(function(i) { return 'icao24=' + i; }).join('&');

    // ── Fuente 1: OpenSky anónimo (sin token) ────────────────────────
    // El auth server de OpenSky bloquea IPs de Cloudflare,
    // pero el DATA server responde correctamente desde Cloudflare.
    // Sin auth: límite ~400 req/día, datos con ~10 s de retardo.
    try {
      var osAnonRes = await fetch(osLiveUrl, {
        headers: { 'User-Agent': 'FalconTracker/1.0 (github.com/kum4no/falcon)' },
        signal: AbortSignal.timeout(10000)
      });
      if (osAnonRes.ok) {
        var osAnonData = await osAnonRes.json();
        var acAnon = normalizeOpenSkyStates(osAnonData.states);
        return new Response(JSON.stringify({ ac: acAnon, source: 'OpenSky' }), {
          status: 200,
          headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders())
        });
      }
      // 404 / 204 → no hay datos pero la fuente responde
      if (osAnonRes.status === 404 || osAnonRes.status === 204) {
        return new Response(JSON.stringify({ ac: [], source: 'OpenSky' }), {
          status: 200,
          headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders())
        });
      }
      // 401 / 429 → prueba con token si hay credenciales
    } catch (eAnon) {
      // OpenSky data server no accesible, pasa a siguiente fuente
    }

    // ── Fuente 2: OpenSky autenticado (si auth server accesible) ─────
    var clientId     = typeof OPENSKY_CLIENT_ID     !== 'undefined' ? OPENSKY_CLIENT_ID     : '';
    var clientSecret = typeof OPENSKY_CLIENT_SECRET !== 'undefined' ? OPENSKY_CLIENT_SECRET : '';

    if (clientId && clientSecret) {
      try {
        var token = await getToken();
        var osAuthRes = await fetch(osLiveUrl, {
          headers: {
            'Authorization': 'Bearer ' + token,
            'User-Agent': 'FalconTracker/1.0 (github.com/kum4no/falcon)'
          },
          signal: AbortSignal.timeout(10000)
        });
        if (osAuthRes.ok) {
          var osAuthData = await osAuthRes.json();
          var acAuth = normalizeOpenSkyStates(osAuthData.states);
          return new Response(JSON.stringify({ ac: acAuth, source: 'OpenSky' }), {
            status: 200,
            headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders())
          });
        }
      } catch (eAuth) {
        // token u OpenSky no disponible con auth
      }
    }

    // ── Fuente 2-4: APIs comunitarias ADS-B (una petición por ICAO) ──
    // Algunas bloquean IPs de Cloudflare, pero las probamos por si acaso.
    // Peticiones individuales (no combinadas) para evitar bloqueos por formato.
    var communityBases = [
      'https://api.airplanes.live/v2/icao/',
      'https://api.adsb.lol/v2/icao/',
      'https://opendata.adsb.fi/api/v2/icao/',
    ];
    var hdrs = {
      'Accept':     'application/json',
      'User-Agent': 'FalconTracker/1.0 (github.com/kum4no/falcon)',
    };

    for (var bi = 0; bi < communityBases.length; bi++) {
      var base = communityBases[bi];
      try {
        var promises = icaoList.map(function(icao) {
          return fetch(base + icao, { headers: hdrs, signal: AbortSignal.timeout(6000) })
            .then(function(r) {
              if (!r.ok) return { ok: false, ac: [] };
              return r.json().then(function(d) { return { ok: true, ac: d.ac || [] }; });
            })
            .catch(function() { return { ok: false, ac: [] }; });
        });

        var results = await Promise.all(promises);
        var anyOk = results.some(function(r) { return r.ok; });

        if (anyOk) {
          var allAc = [];
          results.forEach(function(r) { allAc = allAc.concat(r.ac); });
          return new Response(JSON.stringify({ ac: allAc, source: 'ADS-B community' }), {
            status: 200,
            headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders())
          });
        }
      } catch (eCom) {
        // prueba siguiente fuente
      }
    }

    // Sin credenciales OpenSky y fuentes comunitarias bloqueadas
    var hint = (clientId && clientSecret)
      ? 'OpenSky no respondió y las fuentes comunitarias están bloqueadas desde Cloudflare.'
      : 'Añade OPENSKY_CLIENT_ID y OPENSKY_CLIENT_SECRET en Settings → Variables del Worker. '
        + 'Crea las credenciales en opensky-network.org → Account → Client Credentials.';

    return jsonResponse({ error: 'Sin datos ADS-B en vivo. ' + hint }, 503);
  }

  // ── /flights — histórico de OpenSky ──────────────────────────────
  if (url.pathname === '/flights') {
    var icao24 = url.searchParams.get('icao24');
    var begin  = url.searchParams.get('begin');
    var end    = url.searchParams.get('end');

    if (!icao24 || !begin || !end)
      return jsonResponse({ error: 'Faltan parámetros: icao24, begin, end' }, 400);
    if (!/^[0-9a-f]{6}$/i.test(icao24))
      return jsonResponse({ error: 'icao24 inválido' }, 400);
    if (parseInt(end) - parseInt(begin) > 7 * 86400)
      return jsonResponse({ error: 'Rango máximo: 7 días por petición' }, 400);

    var flToken;
    try {
      flToken = await getToken();
    } catch (e) {
      return jsonResponse({ error: 'Error OAuth2: ' + e.message }, 502);
    }

    var osUrl = 'https://opensky-network.org/api/flights/aircraft'
      + '?icao24=' + icao24.toLowerCase()
      + '&begin=' + begin
      + '&end=' + end;

    var osRes2;
    try {
      osRes2 = await fetch(osUrl, {
        headers: { 'Authorization': 'Bearer ' + flToken },
        signal: AbortSignal.timeout(15000)
      });
    } catch (e) {
      return jsonResponse({ error: 'OpenSky no disponible: ' + e.message }, 502);
    }

    if (osRes2.status === 404 || osRes2.status === 204) {
      return new Response('[]', {
        status: 200,
        headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders())
      });
    }
    if (!osRes2.ok) {
      return jsonResponse({ error: 'OpenSky devolvió ' + osRes2.status }, osRes2.status);
    }

    var osBody = await osRes2.text();
    return new Response(osBody, {
      status: 200,
      headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders())
    });
  }

  return jsonResponse({ error: 'Rutas disponibles: /live  /flights' }, 404);
}

// ── Normalizar OpenSky State Vectors → ADSBexchange v2 ───────────
// s = [icao24, callsign, country, time_pos, last_contact,
//       lon, lat, baro_alt(m), on_ground, velocity(m/s),
//       true_track, vert_rate(m/s), sensors, geo_alt(m),
//       squawk, spi, pos_source]
function normalizeOpenSkyStates(states) {
  return (states || []).map(function(s) {
    var onGround = s[8] === true;
    var baroM    = s[7];   // metros, puede ser null
    var geoM     = s[13];  // metros, puede ser null
    var altM     = baroM != null ? baroM : geoM;

    return {
      hex:      (s[0] || '').toLowerCase(),
      flight:   s[1] ? s[1].trim() : '',
      lat:      s[6],
      lon:      s[5],
      // ADSBexchange v2 usa pies; el frontend convierte pies → metros
      alt_baro: onGround ? 'ground'
               : (altM != null ? Math.round(altM * 3.28084) : null),
      // ADSBexchange v2 usa nudos; el frontend convierte nudos → m/s
      gs:       s[9]  != null ? Math.round(s[9]  * 1.94384) : null,
      track:    s[10],
      // ADSBexchange v2 usa ft/min
      baro_rate: s[11] != null ? Math.round(s[11] * 196.85) : null,
      squawk:   s[14] || null,
    };
  });
}

// ── OAuth2 para OpenSky ───────────────────────────────────────────
async function getToken() {
  var now = Date.now();
  if (cachedToken && now < tokenExpiry - 30000) return cachedToken;

  // Variables de entorno accesibles como globales en Service Worker format
  var clientId     = typeof OPENSKY_CLIENT_ID     !== 'undefined' ? OPENSKY_CLIENT_ID     : '';
  var clientSecret = typeof OPENSKY_CLIENT_SECRET !== 'undefined' ? OPENSKY_CLIENT_SECRET : '';

  if (!clientId || !clientSecret)
    throw new Error('Faltan OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET en Settings → Variables');

  var body = 'grant_type=client_credentials'
    + '&client_id='     + encodeURIComponent(clientId)
    + '&client_secret=' + encodeURIComponent(clientSecret);

  var res;
  try {
    res = await fetch(
      'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body,
        signal: AbortSignal.timeout(10000)
      }
    );
  } catch (e) {
    throw new Error('Timeout al obtener token OpenSky: ' + e.message);
  }

  if (!res.ok) {
    var txt = await res.text().catch(function(){ return ''; });
    throw new Error('Token HTTP ' + res.status + ': ' + txt.slice(0, 200));
  }

  var data = await res.json();
  cachedToken = data.access_token;
  tokenExpiry = now + data.expires_in * 1000;
  return cachedToken;
}

// ── Helpers ───────────────────────────────────────────────────────
function corsHeaders() {
  return {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
}

function jsonResponse(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders())
  });
}
