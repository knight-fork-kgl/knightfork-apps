// プロンプトゴマ 全体ランキング用 Cloudflare Worker
// 役割: 対戦結果の受け付け（POST /score）と順位表の返却（GET /ranking）
//       ＋ ランダム対戦の合流所（ロビー、v42 で追加）
// 保存: Workers KV（バインディング名 RANK_KV）
// 仕様:
// - 内部キーは端末ごとのランダムID（名前は表示専用・重複可）
// - レート範囲チェック等の最小限の荒らし対策、同IDからの送信は10秒に1回まで
// - 同点は「そのレートに先に到達した人（rating の最終変化時刻が早い人）」を上に
// - 月間は現在の年月（JST）の記録だけを集計対象にする
// ロビー仕様（v42）:
// - 待機エントリは "l:" + clientId に {clientId, peerId, name, ts, hb} を保存する
//   ts = 初回登録時刻（並び順の決定用）、hb = 最終ハートビート（新鮮さの判定用）
// - find は「自分より前から待っている人」だけを返す。2人が同時に探し合って
//   両方ともゲストになってしまう噛み合いを防ぐため（同着は clientId の
//   小さい方を先に待っていた扱いにする）
// - 見つけた側が相手のエントリを削除する（成立済みとしてリストから消える）。
//   同時に "c:" + clientId へ成立済みマーカー（30秒）を残す。削除された側は
//   自分が成立したことを知らないままハートビートで再登録しようとするが、
//   マーカーがある間は join が claimed:true を返して再登録させない
//   （再登録されると新しい待機として他人に見つかってしまうため）。
//   また、自分のエントリが無い状態での find は常に found:false を返す
//   （成立済みで消えた直後に、自分が他人を成立済みにしてしまうのを防ぐ）

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function jstMonth() {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0");
}

function validInt(v, min, max) {
  return Number.isInteger(v) && v >= min && v <= max;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/score") {
      let b;
      try { b = await request.json(); } catch (e) { return json({ ok: false, err: "bad json" }, 400); }
      const id = String(b.id || "");
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return json({ ok: false, err: "bad id" }, 400);
      const name = String(b.name || "ゲスト").slice(0, 12);
      const ratingAll = b.ratingAll, ratingMonth = b.ratingMonth;
      const wins = b.wins, losses = b.losses;
      if (!validInt(ratingAll, 100, 5000) || !validInt(ratingMonth, 100, 5000) ||
          !validInt(wins, 0, 1000000) || !validInt(losses, 0, 1000000)) {
        return json({ ok: false, err: "out of range" }, 400);
      }
      const key = "p:" + id;
      const prevRaw = await env.RANK_KV.get(key);
      const now = Date.now();
      let prev = null;
      if (prevRaw) { try { prev = JSON.parse(prevRaw); } catch (e) { prev = null; } }
      if (prev && now - (prev.ts || 0) < 10000) return json({ ok: false, err: "too fast" }, 429);
      // そのレートに到達した時刻（同点時の並び順用）。レートが変わった時だけ更新
      const reachedAll = prev && prev.ratingAll === ratingAll ? prev.reachedAll : now;
      const reachedMonth = prev && prev.ratingMonth === ratingMonth ? prev.reachedMonth : now;
      const rec = {
        id, name, ratingAll, ratingMonth, wins, losses,
        month: jstMonth(), ts: now, reachedAll, reachedMonth,
      };
      await env.RANK_KV.put(key, JSON.stringify(rec));
      return json({ ok: true });
    }

    if (request.method === "GET" && url.pathname === "/ranking") {
      const myId = url.searchParams.get("id") || "";
      const list = await env.RANK_KV.list({ prefix: "p:", limit: 1000 });
      const recs = [];
      for (const k of list.keys) {
        const raw = await env.RANK_KV.get(k.name);
        if (!raw) continue;
        try { recs.push(JSON.parse(raw)); } catch (e) { /* skip */ }
      }
      const month = jstMonth();
      const pub = (r) => ({ name: r.name, ratingAll: r.ratingAll, ratingMonth: r.ratingMonth, wins: r.wins, losses: r.losses });
      const all = recs.slice().sort((a, b) => b.ratingAll - a.ratingAll || a.reachedAll - b.reachedAll);
      const mon = recs.filter(r => r.month === month)
        .sort((a, b) => b.ratingMonth - a.ratingMonth || a.reachedMonth - b.reachedMonth);
      const rankOf = (arr) => {
        const i = arr.findIndex(r => r.id === myId);
        return i >= 0 ? { rank: i + 1, total: arr.length, me: pub(arr[i]) } : { rank: null, total: arr.length };
      };
      return json({
        ok: true, month,
        allTop: all.slice(0, 50).map(pub),
        monthTop: mon.slice(0, 50).map(pub),
        myAll: myId ? rankOf(all) : null,
        myMonth: myId ? rankOf(mon) : null,
      });
    }

    // ---- ロビー（v42）: ランダム対戦の合流所 ----
    if (request.method === "POST" && url.pathname === "/lobby/join") {
      let b;
      try { b = await request.json(); } catch (e) { return json({ ok: false, err: "bad json" }, 400); }
      const clientId = String(b.clientId || "");
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(clientId)) return json({ ok: false, err: "bad clientId" }, 400);
      const peerId = String(b.peerId || "");
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(peerId)) return json({ ok: false, err: "bad peerId" }, 400);
      const name = String(b.name || "ゲスト").slice(0, 12);
      const key = "l:" + clientId;
      const now = Date.now();
      // 成立済みマーカーが新鮮な間は再登録しない（相手が接続してくるのを待つ状態）
      const claimRaw = await env.RANK_KV.get("c:" + clientId);
      if (claimRaw) {
        try {
          const c = JSON.parse(claimRaw);
          if (c && now - (c.ts || 0) <= 30000) return json({ ok: true, claimed: true, ts: c.ts });
        } catch (e) { /* 壊れたマーカーは無視 */ }
      }
      // ハートビート（同じ peerId での再登録）では初回登録時刻 ts を保つ
      let ts = now;
      const prevRaw = await env.RANK_KV.get(key);
      if (prevRaw) {
        try {
          const prev = JSON.parse(prevRaw);
          if (prev && prev.peerId === peerId && prev.ts) ts = prev.ts;
        } catch (e) { /* 壊れた記録は新規扱い */ }
      }
      const rec = { clientId, peerId, name, ts, hb: now };
      await env.RANK_KV.put(key, JSON.stringify(rec), { expirationTtl: 120 });
      return json({ ok: true, ts });
    }

    if (request.method === "GET" && url.pathname === "/lobby/find") {
      const clientId = url.searchParams.get("clientId") || "";
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(clientId)) return json({ ok: false, err: "bad clientId" }, 400);
      const now = Date.now();
      // 自分のエントリが無い（未登録・成立済みで削除直後など）なら誰も見つけない
      const myRaw = await env.RANK_KV.get("l:" + clientId);
      if (!myRaw) return json({ ok: true, found: false });
      let myTs = now;
      try {
        const me = JSON.parse(myRaw);
        if (me && me.ts) myTs = me.ts;
      } catch (e) { /* 壊れた自分の記録は現在時刻を基準にする */ }
      const list = await env.RANK_KV.list({ prefix: "l:", limit: 1000 });
      let best = null;
      for (const k of list.keys) {
        const raw = await env.RANK_KV.get(k.name);
        if (!raw) continue;
        let e;
        try { e = JSON.parse(raw); } catch (err) { continue; }
        if (!e || e.clientId === clientId || !e.peerId) continue;
        if (now - (e.hb || e.ts || 0) > 25000) continue; // 25秒以上ハートビートが無い待機は無視
        // 自分より前から待っている人だけを相手にする（両側ゲスト化の防止）
        const older = e.ts < myTs || (e.ts === myTs && e.clientId < clientId);
        if (!older) continue;
        if (!best || e.ts < best.ts || (e.ts === best.ts && e.clientId < best.clientId)) best = e;
      }
      if (!best) return json({ ok: true, found: false });
      // 見つけた側が「成立済み」として相手を待機リストから消し、
      // 成立済みマーカーを残す（相手の再登録を30秒止める）
      await env.RANK_KV.delete("l:" + best.clientId);
      await env.RANK_KV.put("c:" + best.clientId, JSON.stringify({ by: clientId, ts: now }), { expirationTtl: 60 });
      return json({ ok: true, found: true, peerId: best.peerId, name: best.name, clientId: best.clientId, ts: best.ts });
    }

    if (request.method === "POST" && url.pathname === "/lobby/leave") {
      let b;
      try { b = await request.json(); } catch (e) { return json({ ok: false, err: "bad json" }, 400); }
      const clientId = String(b.clientId || "");
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(clientId)) return json({ ok: false, err: "bad clientId" }, 400);
      await env.RANK_KV.delete("l:" + clientId);
      await env.RANK_KV.delete("c:" + clientId); // 成立済みマーカーも消す（次回すぐ再登録できるように）
      return json({ ok: true });
    }

    return json({ ok: false, err: "not found" }, 404);
  },
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status, headers: { "Content-Type": "application/json", ...CORS },
  });
}
