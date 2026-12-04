// TVBox 弹幕直出接口（由 xifan-danmaku-proxy 合并而来）
// GET /api/v2/dm?title=<剧名>&year=<年份>&ep=<集序,从1起>[&season=<季>]
// TVBox 脚本 play() 只能返回一个 danmaku 地址，播放器 GET 后需直接拿到 {count, comments:[{p,m}]}，
// 因此这里在同一请求内完成 match → comment，复用上游的匹配与平台优选逻辑；
// 同一请求内完成也避免了 CF Workers 无状态部署下 episodeId 跨 isolate 丢失的问题。
import { Envs } from '../configs/envs.js';
import { jsonResponse } from '../utils/http-util.js';
import { globals } from '../configs/globals.js';
import { log } from '../utils/log-util.js';
import { findUrlById, getCommentCache } from '../utils/cache-util.js';
import { getComment, matchAnime } from './dandan-api.js';

const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const EMPTY = { count: 0, comments: [] };

function cnToInt(s) {
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  if (s.length === 1) return CN_NUM[s] || null;
  if (s.startsWith('十')) return 10 + (CN_NUM[s[1]] || 0);
  if (s.length === 2 && s[1] === '十') return (CN_NUM[s[0]] || 0) * 10;
  if (s.length === 3 && s[1] === '十') return (CN_NUM[s[0]] || 0) * 10 + (CN_NUM[s[2]] || 0);
  return null;
}

// 拆出标题尾部的季号：「凡人修仙传 第二季」→ { title: 凡人修仙传, season: 2 }
export function splitSeason(rawTitle) {
  const title = String(rawTitle || '').trim();
  const m = title.match(/^(.*?)[\s·:：-]*(?:第\s*([0-9一二三四五六七八九十]+)\s*[季部]|S(?:eason)?\s*(\d{1,2}))\s*$/i);
  if (m && m[1].trim()) {
    const season = m[2] ? cnToInt(m[2]) : parseInt(m[3], 10);
    if (season) return { title: m[1].trim(), season };
  }
  return { title, season: null };
}

// 组装上游 /api/v2/match 可解析的文件名：「剧名.2020.S01E03」
export function buildMatchFileName(title, year, season, ep) {
  const pad = (n) => String(n).padStart(2, '0');
  const y = /^(?:19|20)\d{2}$/.test(String(year || '')) ? `.${year}` : '';
  return `${title}${y}.S${pad(season)}E${pad(ep)}`;
}

function dmResponse(data) {
  const ok = data && Array.isArray(data.comments) && data.comments.length > 0;
  const res = jsonResponse(ok ? data : EMPTY, 200);
  // 有弹幕时允许 CDN/客户端缓存 30 分钟；空结果不缓存，避免把一次失败固化
  res.headers.set('Cache-Control', ok ? 'public, max-age=1800' : 'no-store');
  return res;
}

// 兜底：本实例匹配不到/取不到弹幕时，转发到 DM_FALLBACK_URL（例如 Cloady 免费实例 https://xxx.cloady.io/<TOKEN>）。
// 带 X-DM-Fallback 头防止两个实例互相兜底形成循环。
async function fetchFallback(url, req) {
  const base = String(Envs.get('DM_FALLBACK_URL', '', 'string', true) || '').trim().replace(/\/+$/, '');
  if (!base || (req && req.headers && req.headers.get('X-DM-Fallback'))) return null;
  const timeoutMs = Math.max(3000, Number(Envs.get('DM_FALLBACK_TIMEOUT', 25000, 'number')) || 25000);
  try {
    const r = await fetch(`${base}/api/v2/dm${url.search}`, {
      headers: { 'X-DM-Fallback': '1' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    const data = await r.json();
    log('info', `[system] [tvbox-dm] fallback ${base} -> ${data?.count ?? 0}`);
    return data && Array.isArray(data.comments) && data.comments.length ? data : null;
  } catch (e) {
    log('warn', `[system] [tvbox-dm] fallback failed: ${e && e.message}`);
    return null;
  }
}

/**
 * @param {URL} url
 * @param {Request} req
 * @param {string} clientIp
 * @param {(ip: string) => boolean} isRateLimited 未命中弹幕缓存时的限流检查
 */
export async function getTvboxDanmaku(url, req, clientIp, isRateLimited) {
  if (url.searchParams.get('debug') === '1') {
    const dbg = { stages: [] };
    const res = await getLocalDanmaku(url, clientIp, isRateLimited, dbg);
    return new Response(JSON.stringify({ count: res?.count ?? 0, comments: [], debug: dbg }), { headers: { 'Content-Type': 'application/json' } });
  }
  let res = await getLocalDanmaku(url, clientIp, isRateLimited);
  if (!res) {
    // 冷节点上聚合搜索偶发失败/超时，内部重试一次（第二次多命中已热缓存）
    res = await getLocalDanmaku(url, clientIp, isRateLimited);
  }
  if (res) return dmResponse(res);
  return dmResponse(await fetchFallback(url, req));
}

async function getLocalDanmaku(url, clientIp, isRateLimited, dbg) {
  const rawTitle = url.searchParams.get('title') || url.searchParams.get('name') || '';
  if (!rawTitle.trim()) return null;
  const year = url.searchParams.get('year') || '';
  const ep = Math.max(1, parseInt(url.searchParams.get('ep') || url.searchParams.get('episode') || '1', 10) || 1);
  const split = splitSeason(rawTitle);
  const season = parseInt(url.searchParams.get('season') || '', 10) || split.season || 1;
  const fileName = buildMatchFileName(split.title, year, season, ep);

  try {
    // Workers 免费计划单请求子请求上限有限，match 聚合搜索与 comment 合并抓取
    // 同处一个请求内会互相挤占额度导致后段抓取全失败。改为经 HTTP 自调用
    // match/comment 接口，使两段各占一个独立请求的额度，并顺带命中边缘缓存。
    const apiBase = url.origin + url.pathname.replace(/\/(?:api\/v2\/)?dm\/?$/, '');
    // 自调用优先走 Service Binding（同 Worker 新请求，各自独立子请求额度）；
    // 直接 fetch 自身 workers.dev 地址会被边缘以 404 拒绝。
    const selfFetch = (globals._edgeEnv && globals._edgeEnv.SELF && typeof globals._edgeEnv.SELF.fetch === 'function')
      ? (u, init) => globals._edgeEnv.SELF.fetch(u, init)
      : fetch;
    let matchData = null;
    try {
      const selfRes = await selfFetch(apiBase + '/api/v2/match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName }),
        signal: AbortSignal.timeout(60000),
      });
      dbg?.stages.push({ selfMatchStatus: selfRes.status });
      if (selfRes.ok) matchData = await selfRes.json();
    } catch (e) {
      dbg?.stages.push({ selfMatchError: String(e && e.message) });
      log('warn', `[system] [tvbox-dm] self match failed, fallback in-process: ${e && e.message}`);
    }
    if (!matchData) {
      const matchReq = new Request(new URL('/api/v2/match', url).toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName }),
      });
      const matchRes = await matchAnime(url, matchReq, clientIp);
      matchData = await matchRes.json();
    }
    const hits = matchData && matchData.isMatched && Array.isArray(matchData.matches)
      ? matchData.matches.filter(m => m && m.episodeId != null).slice(0, 3) : [];
    dbg?.stages.push({ fileName, isMatched: matchData?.isMatched, hits: hits.map(h => ({ t: h.animeTitle, id: h.episodeId })) });
    if (!hits.length) {
      log('info', `[system] [tvbox-dm] no match for ${fileName}`);
      return null;
    }

    // 逐个候选尝试取弹幕：不同来源的抓取成功率在边缘节点上差异明显，首选为空时换下一个
    for (const hit of hits) {
      const videoUrl = findUrlById(Number(hit.episodeId));
      const cached = videoUrl ? getCommentCache(videoUrl) !== null : false;
      if (!cached && isRateLimited && isRateLimited(clientIp)) return null;

      let data = null;
      try {
        const selfRes = await selfFetch(`${apiBase}/api/v2/comment/${hit.episodeId}?format=json`, {
          signal: AbortSignal.timeout(60000),
        });
        if (selfRes.ok) data = await selfRes.json();
      } catch (e) {
        log('warn', `[system] [tvbox-dm] self comment failed, fallback in-process: ${e && e.message}`);
      }
      if (!data || !Array.isArray(data.comments) || !data.comments.length) {
        const commentRes = await getComment(`/api/v2/comment/${hit.episodeId}`, 'json', false, clientIp);
        data = await commentRes.json();
      }
      dbg?.stages.push({ hit: hit.animeTitle, id: hit.episodeId, count: data?.count ?? 0 });
      log('info', `[system] [tvbox-dm] ${fileName} -> ${hit.animeTitle} / ${hit.episodeTitle}: ${data?.count ?? 0}`);
      if (data && Array.isArray(data.comments) && data.comments.length) return data;
    }
    return null;
  } catch (e) {
    log('error', `[system] [tvbox-dm] failed for ${fileName}: ${e && e.message}`);
    return null;
  }
}
