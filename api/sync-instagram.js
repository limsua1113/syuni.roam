// Vercel Serverless Function: Instagram 릴스 -> Supabase(reels, status='pending') 자동 등록
// 필요한 환경변수: IG_TOKEN, IG_USER_ID, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CRON_SECRET
const SB = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const svc = () => (KEY && KEY.startsWith('eyJ') ? { apikey: KEY, Authorization: 'Bearer ' + KEY } : { apikey: KEY });

async function sb(path, opts = {}) {
  const r = await fetch(SB + '/rest/v1/' + path, {
    ...opts,
    headers: { ...svc(), 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const t = await r.text();
  if (!r.ok) throw new Error('supabase ' + r.status + ': ' + t);
  return t ? JSON.parse(t) : null;
}

// 크론(CRON_SECRET) 또는 로그인한 관리자만 허용
async function authorized(req) {
  const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!tok) return false;
  if (process.env.CRON_SECRET && tok === process.env.CRON_SECRET) return true;
  const u = await fetch(SB + '/auth/v1/user', { headers: { apikey: KEY, Authorization: 'Bearer ' + tok } });
  if (!u.ok) return false;
  const { id } = await u.json();
  if (!id) return false;
  const a = await sb('admin_users?select=user_id&user_id=eq.' + encodeURIComponent(id));
  return !!(a && a.length);
}

// 토큰은 60일짜리라서, 7일마다 자동으로 연장해서 DB에 저장
async function getToken() {
  if (process.env.IG_USER_ID) return process.env.IG_TOKEN; // 시스템 사용자 토큰: 만료 없음
  const rows = await sb('ig_token?select=token,updated_at&id=eq.1');
  const row = rows && rows[0];
  let tok = (row && row.token) || process.env.IG_TOKEN;
  if (!tok) throw new Error('IG_TOKEN 환경변수가 없어요');
  const age = row ? Date.now() - new Date(row.updated_at).getTime() : Infinity;
  if (age > 7 * 864e5) {
    try {
      const r = await fetch('https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=' + encodeURIComponent(tok));
      const j = await r.json();
      if (j.access_token) {
        tok = j.access_token;
        await sb('ig_token?on_conflict=id', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify({ id: 1, token: tok, updated_at: new Date().toISOString() }),
        });
      }
    } catch (e) { /* 연장 실패해도 기존 토큰으로 계속 진행 */ }
  }
  return tok;
}

const shortcode = (url) => ((url || '').match(/instagram\.com\/(?:[^\/]+\/)?(?:reel|p)\/([^\/?]+)/) || [])[1];

// 인스타 썸네일 주소는 며칠 뒤 만료되므로 Supabase 저장소로 복사
async function keepThumb(id, url) {
  if (!url) return null;
  try {
    const img = await fetch(url);
    if (!img.ok) return url;
    const buf = Buffer.from(await img.arrayBuffer());
    const up = await fetch(SB + '/storage/v1/object/place-photos/reels/' + id + '.jpg', {
      method: 'POST',
      headers: { ...svc(), 'Content-Type': 'image/jpeg', 'x-upsert': 'true' },
      body: buf,
    });
    return up.ok ? SB + '/storage/v1/object/public/place-photos/reels/' + id + '.jpg' : url;
  } catch (e) { return url; }
}

module.exports = async (req, res) => {
  try {
    if (!SB || !KEY) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 환경변수가 없어요');
    if (!(await authorized(req))) return res.status(401).json({ error: 'unauthorized' });

    const token = await getToken();
    const fields = 'id,caption,media_type,media_product_type,permalink,thumbnail_url,timestamp';
    const base = process.env.IG_USER_ID
      ? 'https://graph.facebook.com/v23.0/' + process.env.IG_USER_ID + '/media'
      : 'https://graph.instagram.com/me/media';
    const r = await fetch(base + '?fields=' + fields + '&limit=30&access_token=' + encodeURIComponent(token));
    const j = await r.json();
    if (!r.ok || j.error) throw new Error('instagram: ' + ((j.error && j.error.message) || r.status));

    const reels = (j.data || [])
      .filter((m) => m.media_product_type === 'REELS' || m.media_type === 'VIDEO')
      .map((m) => ({ m, id: shortcode(m.permalink) }))
      .filter((x) => x.id);
    if (!reels.length) return res.status(200).json({ added: 0, skipped: 0, total: 0 });

    const list = reels.map((x) => '"' + x.id + '"').join(',');
    const have = await sb('reels?select=media_id&media_id=in.' + encodeURIComponent('(' + list + ')'));
    const haveSet = new Set((have || []).map((x) => x.media_id));
    const fresh = reels.filter((x) => !haveSet.has(x.id));

    const rows = [];
    for (const { m, id } of fresh) {
      rows.push({
        media_id: id,
        permalink: m.permalink.split('?')[0],
        caption: m.caption || null,
        thumbnail_url: await keepThumb(id, m.thumbnail_url),
        posted_at: m.timestamp,
        status: 'pending',
      });
    }
    if (rows.length) {
      await sb('reels?on_conflict=media_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify(rows),
      });
    }
    res.status(200).json({ added: rows.length, skipped: reels.length - rows.length, total: reels.length });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
};
