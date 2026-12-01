/**
 * Cloudflare Worker — Proxy para Falcon Tracker
 * Formato: Service Worker (compatible con el uploader drag-and-drop de Cloudflare)
 *
 * Variables de entorno (Settings → Variables del Worker):
 *   OPENSKY_CLIENT_ID     — client_id de tu cuenta OpenSky
 *   OPENSKY_CLIENT_SECRET — client_secret de tu cuenta OpenSky
 *
 * Rutas:
 *   GET /live?icao24=340187,340188,...   → datos en vivo de adsb.fi
 *   GET /flights?icao24=X&begin=T&end=T → histórico de OpenSky
 *
 * Cómo desplegar:
 *  1. Workers & Pages → Create → Create Worker → Edit code (no drag&drop)
 *  2. Pega este código → Deploy
 *  3. Settings → Variables → añade OPENSKY_CLIENT_ID y OPENSKY_CLIENT_SECRET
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

  // ── /live — datos en vivo con fallback entre fuentes ADS-B ───────
  if (url.pathname === '/live') {
    var icaos = url.searchParams.get('icao24');
    if (!icaos) return jsonResponse({ error: 'Falta parámetro icao24' }, 400);

    // Varias fuentes ADS-B compatibles con ADSBexchange v2 schema.
    // Se prueban en orden hasta que una responda con 2xx.
    var sources = [
      'https://api.airplanes.live/v2/icao/'    + icaos,
      'https://api.adsb.lol/v2/icao/'          + icaos,
      'https://opendata.adsb.fi/api/v2/icao/'  + icaos,
    ];

    var hdrs = {
      'Accept':     'application/json',
      'User-Agent': 'FalconTracker/1.0 (github.com/kum4no/falcon)',
    };

    for (var i = 0; i < sources.length; i++) {
      try {
        var src = sources[i];
        var r = await fetch(src, { headers: hdrs });
        if (r.ok) {
          var body = await r.text();
          return new Response(body, {
            status: 200,
            headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders())
          });
        }
        // Si no es 2xx, prueba la siguiente fuente
      } catch (e) {
        // Red caída, prueba la siguiente
      }
    }

    return jsonResponse({ error: 'Ninguna fuente ADS-B disponible (airplanes.live / adsb.lol / adsb.fi)' }, 503);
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

    var token;
    try {
      token = await getToken();
    } catch (e) {
      return jsonResponse({ error: 'Error OAuth2: ' + e.message }, 502);
    }

    var osUrl = 'https://opensky-network.org/api/flights/aircraft'
      + '?icao24=' + icao24.toLowerCase()
      + '&begin=' + begin
      + '&end=' + end;

    var osRes;
    try {
      osRes = await fetch(osUrl, {
        headers: { 'Authorization': 'Bearer ' + token }
      });
    } catch (e) {
      return jsonResponse({ error: 'OpenSky no disponible: ' + e.message }, 502);
    }

    if (osRes.status === 404 || osRes.status === 204) {
      return new Response('[]', {
        status: 200,
        headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders())
      });
    }
    if (!osRes.ok) {
      return jsonResponse({ error: 'OpenSky devolvió ' + osRes.status }, osRes.status);
    }

    var osBody = await osRes.text();
    return new Response(osBody, {
      status: 200,
      headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders())
    });
  }

  return jsonResponse({ error: 'Rutas: /live  /flights' }, 404);
}

// ── OAuth2 para OpenSky ───────────────────────────────────────────
async function getToken() {
  var now = Date.now();
  if (cachedToken && now < tokenExpiry - 30000) return cachedToken;

  // Variables de entorno accesibles como globales en Service Worker format
  var clientId     = typeof OPENSKY_CLIENT_ID     !== 'undefined' ? OPENSKY_CLIENT_ID     : '';
  var clientSecret = typeof OPENSKY_CLIENT_SECRET !== 'undefined' ? OPENSKY_CLIENT_SECRET : '';

  if (!clientId || !clientSecret)
    throw new Error('Faltan variables OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET en Settings → Variables');

  var body = 'grant_type=client_credentials'
    + '&client_id='     + encodeURIComponent(clientId)
    + '&client_secret=' + encodeURIComponent(clientSecret);

  var res = await fetch(
    'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body
    }
  );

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
