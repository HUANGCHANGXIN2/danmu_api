// 稀饭播放地址签发中转（Pages Functions 版）：与 Worker 版 /relay/xifan-playback 同逻辑，
// 供 workers.dev 域名直连不通时作备用入口。仅转发固定目标与固定请求体字段。
export async function onRequestPost(context) {
  try {
    const body = await context.request.json().catch(() => ({}));
    const episodeId = Number(body.episode_id);
    const sourceId = body.source_id !== undefined ? Number(body.source_id) : undefined;
    if (!Number.isSafeInteger(episodeId) || episodeId <= 0) {
      return new Response(JSON.stringify({ ok: false, error: "bad_request" }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    const payload = { action: "fallback", episode_id: episodeId };
    if (Number.isSafeInteger(sourceId) && sourceId > 0) payload.source_id = sourceId;
    const cacheKey = new Request(`https://relay-cache.internal/xifan/${episodeId}/${payload.source_id || 0}`);
    const edgeCache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
    if (edgeCache) {
      const hit = await edgeCache.match(cacheKey).catch(() => null);
      if (hit) return hit;
    }
    const upstream = await fetch("https://api.xifanacg.com/functions/v1/issue-web-playback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        "Referer": "https://next.xifanacg.com/",
        "Origin": "https://next.xifanacg.com",
        "apikey": "sb_publishable_OBIVAWACIX6lPXrO98_z24_HcsmalkA",
        "Authorization": "Bearer sb_publishable_OBIVAWACIX6lPXrO98_z24_HcsmalkA",
      },
      body: JSON.stringify(payload),
    });
    const text = await upstream.text();
    const resp = new Response(text, { status: upstream.status, headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=600" } });
    if (edgeCache && upstream.ok) {
      try { await edgeCache.put(cacheKey, resp.clone()); } catch (e) {}
    }
    return resp;
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: "relay_failed" }), { status: 502, headers: { "Content-Type": "application/json" } });
  }
}
