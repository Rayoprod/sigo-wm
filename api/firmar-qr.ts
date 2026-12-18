import { createHmac } from 'crypto';
import { createClient } from '@supabase/supabase-js';

/**
 * Firma el QR de transferencia de carga (HMAC-SHA256 + vencimiento).
 *
 * La clave QR_HMAC_KEY vive SOLO como variable de entorno en Vercel: este
 * repositorio es público y el bundle de Angular lo puede leer cualquiera, así
 * que la web nunca firma en el navegador. La app móvil comparte la misma clave
 * (repositorio privado) y verifica sin conexión.
 *
 * Formato (idéntico a QrFirmaService en sigo_wm_mobile):
 *   sigo_wm://2.<payload>.<exp>.<firma>
 *   firma = Base64URL sin relleno de HMAC-SHA256("2.<payload>.<exp>")
 * El vencimiento lo fija el servidor; el cliente no puede pedir uno mayor.
 */

const supabaseUrl = process.env['SUPABASE_URL'] || 'https://tgmtncszewvfxspcxgrf.supabase.co';
const supabaseAnonKey = process.env['SUPABASE_ANON_KEY'] || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRnbXRuY3N6ZXd2ZnhzcGN4Z3JmIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODE5MDAwMjksImV4cCI6MjA5NzQ3NjAyOX0.sO7PBGT8HpvfrCiwuKPw3lFcq6EXq9VuVQ4B-4cjbxg';

const VERSION = '2';
const TTL_SEGUNDOS = 24 * 60 * 60;
const MAX_PAYLOAD = 6000; // un QR nivel M no admite mucho más
const BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;
const ROLES_PERMITIDOS = ['admin', 'despachador'];

export function firmarQr(payload: string, clave: string, ahoraMs = Date.now()): string {
  const exp = Math.floor(ahoraMs / 1000) + TTL_SEGUNDOS;
  const mensaje = `${VERSION}.${payload}.${exp}`;
  const firma = createHmac('sha256', clave).update(mensaje, 'utf8').digest('base64url');
  return `sigo_wm://${mensaje}.${firma}`;
}

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const clave = process.env['QR_HMAC_KEY'];
  if (!clave) {
    console.error('Falta configurar QR_HMAC_KEY en Vercel.');
    return res.status(500).json({ error: 'El servidor no tiene configurada la clave de firma del QR.' });
  }

  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    return res.status(401).json({ error: 'No autorizado. Se requiere token de sesión.' });
  }

  // Cliente con el JWT del usuario: el RLS de 'usuarios' le deja leer su fila.
  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { autoRefreshToken: false, persistSession: false }
  });

  const { data: { user }, error: authError } = await supabase.auth.getUser(token);
  if (authError || !user) {
    return res.status(401).json({ error: 'Sesión de usuario no válida o expirada.' });
  }

  const { data: usuario } = await supabase
    .from('usuarios')
    .select('rol, es_superadmin')
    .eq('id', user.id)
    .single();
  const roles: string[] = Array.isArray(usuario?.rol) ? usuario.rol : (usuario?.rol ? [usuario.rol] : []);
  if (usuario?.es_superadmin !== true && !roles.some(r => ROLES_PERMITIDOS.includes(r))) {
    return res.status(403).json({ error: 'Solo administradores y despachadores pueden generar el QR de carga.' });
  }

  const payload = String(req.body?.payload || '');
  if (payload.length > MAX_PAYLOAD) {
    return res.status(413).json({ error: 'El viaje tiene demasiados ítems para un solo QR. Divide la carga en más viajes.' });
  }
  if (!payload || !BASE64_REGEX.test(payload)) {
    return res.status(400).json({ error: 'Contenido del QR inválido.' });
  }

  return res.status(200).json({ qr: firmarQr(payload, clave) });
}
