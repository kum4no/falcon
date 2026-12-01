/**
 * Cloudflare Worker — Proxy OpenSky para Falcon Tracker
 *
 * Variables de entorno requeridas (ponlas en el dashboard de Cloudflare):
 *   OPENSKY_CLIENT_ID     — tu client_id de la cuenta OpenSky
 *   OPENSKY_CLIENT_SECRET — tu client_secret de la cuenta OpenSky
 *
 * Cómo desplegar (5 min):
 *  1. Ve a https://dash.cloudflare.com → Workers & Pages → Create
 *  2. "Create Worker" → pega este código → Deploy
 *  3. Settings → Variables → añade OPENSKY_CLIENT_ID y OPENSKY_CLIENT_SECRET
 *  4. Copia la URL del Worker (ej. https://falcon-proxy.tuusuario.workers.dev)
 *  5. Pégala en el campo "Worker URL" del Falcon Tracker (pestaña Config)
 *
 * Cómo obtener las credenciales OAuth2 de OpenSky:
 *  1. Crea cuenta en https://opensky-network.org
 *  2. Ve a tu perfil → "API Credentials"
 *  3. Crea un nuevo cliente → guarda client_id y client_secret
 *  (Desde marzo 2026 ya no se acepta usuario/contraseña, solo OAuth2)
 */

// Cache de token en memoria (se mantiene mientras el Worker esté caliente)
let cachedToken = null;
let tokenExpiry  = 0;

export default {
  async fetch(request, env) {

    // ── CORS preflight ──────────────────────────────────────────────
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(),
      });
    }

    // Solo GET
    if (request.method !== 'GET') {
      return new Response('Method Not Allowed', { status: 405, headers: corsHeaders() });
    }

    const url = new URL(request.url);

    // ── Ruta en vivo: GET /live?icao24=340187,340188,... ───────────
    // Proxy a opendata.adsb.fi (que no envía CORS headers desde el browser)
    if (url.pathname === '/live') {
      const icaos = url.searchParams.get('icao24');
      if (!icaos) return json({ error: 'Missing icao24 param' }, 400);
      try {
        const fiRes = await fetch(`https://opendata.adsb.fi/api/v2/icao/${icaos}`, {
          headers: { 'Accept': 'application/json' },
        });
        const body = await fiRes.text();
        return new Response(body, {
          status: fiRes.status,
          headers: { ...corsHeaders(), 'Content-Type': 'application/json' },
        });
      } catch (e) {
        return json({ error: 'adsb.fi unreachable: ' + e.message }, 502);
      }
    }

    // ── Ruta histórico: GET /flights?icao24=XXXX&begin=EPOCH&end=EPOCH
    if (url.pathname !== '/flights') {
      return json({ error: 'Rutas disponibles: /live  /flights' }, 404);
    }

    const icao24 = url.searchParams.get('icao24');
    const begin  = url.searchParams.get('begin');
    const end    = url.searchParams.get('end');

    if (!icao24 || !begin || !end) {
      return json({ error: 'Missing params: icao24, begin, end' }, 400);
    }

    // ── Validación básica ───────────────────────────────────────────
    if (!/^[0-9a-f]{6}$/i.test(icao24))
      return json({ error: 'Invalid icao24' }, 400);
    if (isNaN(parseInt(begin)) || isNaN(parseInt(end)))
      return json({ error: 'begin/end must be UNIX timestamps' }, 400);
    if (parseInt(end) - parseInt(begin) > 7 * 86400)
      return json({ error: 'Max range is 7 days per request' }, 400);

    // ── OAuth2 token ────────────────────────────────────────────────
    let token;
    try {
      token = await getToken(env);
    } catch (e) {
      return json({ error: 'OAuth2 error: ' + e.message }, 502);
    }

    // ── Llamada a OpenSky ───────────────────────────────────────────
    const osUrl = `https://opensky-network.org/api/flights/aircraft?icao24=${icao24.toLowerCase()}&begin=${begin}&end=${end}`;
    let osRes;
    try {
      osRes = await fetch(osUrl, {
        headers: { 'Authorization': 'Bearer ' + token },
        cf: { cacheTtl: 300 },   // Cloudflare cachea la respuesta 5 min
      });
    } catch (e) {
      return json({ error: 'OpenSky unreachable: ' + e.message }, 502);
    }

    if (osRes.status === 404 || osRes.status === 204) {
      return new Response('[]', { status: 200, headers: { ...corsHeaders(), 'Content-Type': 'application/json' } });
    }
    if (!osRes.ok) {
      return json({ error: `OpenSky returned ${osRes.status}` }, osRes.status);
    }

    const body = await osRes.text();
    return new Response(body, {
      status: 200,
      headers: { ...corsHeaders(), 'Content-Type': 'application/json' },
    });
  },
};

// ────────────────────────────────────────────────────────────────────
// OAuth2 client_credentials — reutiliza el token hasta que expire
// ────────────────────────────────────────────────────────────────────
async function getToken(env) {
  const now = Date.now();
  if (cachedToken && now < tokenExpiry - 30_000) return cachedToken;

  if (!env.OPENSKY_CLIENT_ID || !env.OPENSKY_CLIENT_SECRET)
    throw new Error('Missing OPENSKY_CLIENT_ID or OPENSKY_CLIENT_SECRET environment variables');

  const res = await fetch(
    'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type:    'client_credentials',
        client_id:     env.OPENSKY_CLIENT_ID,
        client_secret: env.OPENSKY_CLIENT_SECRET,
      }),
    }
  );

  if (!res.ok) {
    const txt = await res.text().catch(()=>'');
    throw new Error(`Token HTTP ${res.status}: ${txt.slice(0,200)}`);
  }

  const data = await res.json();
  cachedToken = data.access_token;
  tokenExpiry = now + data.expires_in * 1000;
  return cachedToken;
}

// ────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────
function corsHeaders() {
  return {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders(), 'Content-Type': 'application/json' },
  });
}
