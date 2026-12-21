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
// 安全対策（v43）:
// - 表示名のNGフィルター（/score と /lobby/join。NGなら400で、既存記録は壊さない。
//   言葉はサーバーを通らないため、クライアント側の同一ロジックで検査する）
// - ブロック: join の exclude（自分が避けたいID一覧、最大200）を待機エントリに
//   一時保存し（TTLは待機と同じ120秒、応答には一切出さない）、find は両方向
//   （自分が避けた相手／自分を避けた相手）を成立させない。見つけてから捨てる形に
//   しないので、相手の待機を消してしまうこともない。IDの一覧を返す経路は作らない
// - 通報: POST /report を KV "r:" + 時刻 + ランダム に最小限だけ保存する
//   （通報者ID・相手ID・理由・相手の表示名と言葉・時刻。個人情報らしい文字列は
//   保存しない）。同IDの連投は60秒に1回まで（"rr:" + id）。TTL 90日。
//   運営は KV の r: プレフィックスで確認する
// - 削除: POST /delete。プレイヤーIDは対戦相手にも見えるため、IDだけでは消せない。
//   端末内だけの秘密のハッシュ（/auth で初回登録、"a:" + id）と一致した時だけ、
//   本人分の p: / l: / c: / rr: / a: を消す。列挙・一括削除の経路は作らない。
//   既存IDの初回登録は先着になる（v43 の画面を開いた時点で登録されるため、
//   旧IDを知る相手に先を越される余地は小さいが、完全には塞げない）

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

// PG43-NG-BEGIN v43: ネット対戦のNGフィルター（クライアントと Worker で同一文面を保つこと）
// 方針: 露骨な差別・性的・暴力的罵倒の代表語と、個人情報らしいパターンだけを弾く。
// 通常語を巻き込まないため、短くて曖昧な語（ばか・sex 等）は「その語だけ」の時だけ弾き、
// 明確な語だけを部分一致にする。辞書80,177語での過剰ブロック実測は
// verification/safety-v43-filter-report.md に残す。COM・ローカル対戦には使わない。
const PG43_NG_SUB = [
  // 性的に露骨な語
  "ちんこ", "まんこ", "せっくす", "せくすしよ", "ふぇら", "射精", "勃起", "ぼっき",
  "陰茎", "いんけい", "膣", "あなる", "ぺにす", "きんたま", "睾丸", "ざーめん", "精液", "せいえき",
  "中出し", "なかだし", "顔射", "乱交", "れいぷ", "強姦", "援交", "援助交際", "売春", "ばいしゅん",
  "痴漢", "猥褻", "わいせつ", "ぽるの", "しこしこ", "おなにー", "ちくび", "乳首", "くりとりす",
  "ばぎな", "どすけべ", "相姦", "ろりこん", "しょたこん", "ぺどふぃりあ", "えろちっく", "裸の写真",
  // 差別的な語
  "きちがい", "気違い", "気狂い", "害児", "知恵遅れ", "ちえおくれ", "めくら", "つんぼ",
  "かたわ", "びっこ", "せむし", "ちんば", "穢多", "非人", "土人", "どじん", "くろんぼ", "黒んぼ",
  "支那人", "しなじん", "ちゃんころ", "にっが", "あいのこ", "蛮人", "ほもやろう",
  // 暴力的な罵倒
  "死ね", "氏ね", "死んでしまえ", "しんでしまえ", "くたばれ", "殺してやる", "ころしてやる",
  "殺すぞ", "ころすぞ", "ぶっ殺す", "ぶっころす", "自殺しろ", "じさつしろ", "くびつれ", "首吊れ",
  "どくず", "どぐされ", "くそやろう", "くそったれ", "くそがき", "くそじじい", "くそばばあ",
  "ばかやろう", "あほやろう", "あほんだら", "ぼけなす", "どあほ", "ごみくず", "くずやろう",
  "かすやろう", "死に損ない", "しにぞこない", "生きる価値なし", "いきるかちなし",
  "生まれてくるな", "うまれてくるな", "脳なし", "のうなし", "ぶさいく",
  // 英語（部分一致しても通常語をほぼ巻き込まないもの）
  "fuck", "bitch", "cunt", "nigger", "nigga", "faggot", "whore", "slut", "bastard",
  "asshole", "dickhead", "dicksuck", "cocksuck", "pussy", "penis", "vagina", "dildo",
  "blowjob", "handjob", "porn", "hentai", "pedophile", "rapist", "rapeyou", "killyourself",
  "retard", "kike", "wetback", "tranny", "shemale", "cumshot", "deepthroat", "gangbang",
  "fck", "fvck", "masturbat", "orgasm", "prostitut", "molester", "sendnudes", "dickpic", "shithead", "bullshit"
];
const PG43_NG_EXACT = [
  "ばか", "馬鹿", "あほ", "阿呆", "くそ", "糞", "ごみ", "かす", "きもい", "うざい",
  "しね", "でぶ", "ぶす", "きも", "きえろ", "消えろ", "うせろ", "失せろ", "ころす", "殺す",
  "じさつ", "自殺", "えろ", "えっち", "すけべ", "おかま", "ほも",
  "sex", "rape", "anal", "cum", "dick", "cock", "homo", "dyke", "chink", "spic", "kys",
  "ass", "shit", "nude", "nudes", "horny", "tits", "boobs", "die"
];
// 正規化: 全半角（NFKC）・大小・カタカナ→ひらがな・小さいかな→大きいかな・
// 長音と区切り記号の除去・数字などの置き換え（b1tch 等）。記号を挟んだ回避
// （ち・ん・こ 等）もここで潰れる
function pg43Normalize(s) {
  let t = String(s == null ? "" : s).normalize("NFKC").toLowerCase();
  t = t.replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60));
  const small = { "ぁ": "あ", "ぃ": "い", "ぅ": "う", "ぇ": "え", "ぉ": "お", "っ": "つ",
                  "ゃ": "や", "ゅ": "ゆ", "ょ": "よ", "ゎ": "わ", "ゕ": "か", "ゖ": "け" };
  t = t.replace(/[ぁぃぅぇぉっゃゅょゎゕゖ]/g, ch => small[ch]);
  t = t.replace(/ー/g, "");
  const leet = { "4": "a", "3": "e", "1": "i", "0": "o", "5": "s", "7": "t", "8": "b", "$": "s", "@": "a" };
  t = t.replace(/[4310578$@]/g, ch => leet[ch]);
  return t.replace(/[^a-z0-9぀-ゟ㐀-䶿一-鿿々]/g, "");
}
// 通常語の巻き込み回避: 辞書実測で見つけた「中にNG語を含む通常語」は、判定前に取り除く
// （パチンコの中の「ちんこ」、カフェラテの中の「ふぇら」、therapist の中の rapist 等）
const PG43_NG_ALLOW = ["パチンコ", "カフェラテ", "therapist", "retardant", "pussycat",
  "bastardsword", "shiitake"];
const PG43_NG_SUB_N = PG43_NG_SUB.map(pg43Normalize);
const PG43_NG_ALLOW_N = PG43_NG_ALLOW.map(pg43Normalize);
const PG43_SNS_SERVICES = ["line", "らいん", "kakao", "かかお", "discord", "ディスコード",
  "telegram", "テレグラム", "instagram", "インスタ", "twitter", "ツイッター",
  "tiktok", "ティックトック", "skype", "スカイプ"].map(pg43Normalize);
const PG43_SNS_ACTIONS = ["アイディー", "交換", "こうかん", "教えて", "おしえて", "連絡",
  "れんらく", "追加して", "ついかして", "フォローして"].map(pg43Normalize);
const PG43_PERSONAL_PHRASES = ["連絡先", "れんらくさき", "電話番号", "でんわばんごう", "住所教えて",
  "じゅうしょおしえて", "本名教えて", "ほんみょうおしえて", "id教えて", "idおしえて"].map(pg43Normalize);
const PG43_NG_EXACT_N = new Set(PG43_NG_EXACT.map(pg43Normalize));
// 個人情報らしいもの: URL・メール・@ID・電話番号らしい数字列・外部連絡先の交換の誘い
function pg43PersonalHit(raw, compact) {
  const t = String(raw == null ? "" : raw).normalize("NFKC").toLowerCase();
  if (/https?:\/\//.test(t) || /www\./.test(t)) return true;
  if (/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/.test(t)) return true;               // メール
  if (/@[a-z0-9_]{3,}/.test(t)) return true;                                      // SNSのID
  if (/(^|[^a-z0-9-])[a-z0-9-]+\.(com|net|org|jp|io|me|gg|xyz|info|biz|dev|app|site|online|co|tv)([^a-z]|$)/.test(t)) return true; // ドメイン
  if (/\d{9,}/.test(t)) return true;                                              // 9桁以上の連続数字
  const seqs = t.match(/[0-9][0-9\s\-()]{7,}[0-9]/g) || [];                       // 区切り入りの数字列
  for (const q of seqs) if (q.replace(/\D/g, "").length >= 10) return true;
  if (/(^|\D)(0[5789]0|050)[\s-]?\d{4}[\s-]?\d{4}(\D|$)/.test(t)) return true;    // 携帯らしい形
  // 外部連絡先の交換の誘い（サービス名＋交換・教えて等。id/dm は語の区切りがある時だけ）
  const wantsContact = PG43_SNS_ACTIONS.some(x => compact.indexOf(x) >= 0) ||
    /(^|[^a-z])(id|dm)([^a-z]|$)/.test(t);
  if (wantsContact && PG43_SNS_SERVICES.some(x => compact.indexOf(x) >= 0)) return true;
  return PG43_PERSONAL_PHRASES.some(x => compact.indexOf(x) >= 0);
}
// 戻り値: null（問題なし）／ { kind: "word" | "personal" }
function pg43CheckText(s) {
  const raw = String(s == null ? "" : s);
  if (!raw.trim()) return null;
  const c = pg43Normalize(raw);
  if (pg43PersonalHit(raw, c)) return { kind: "personal" };
  if (PG43_NG_EXACT_N.has(c)) return { kind: "word" };
  let v = c;
  for (const a of PG43_NG_ALLOW_N) v = v.split(a).join("");
  for (const w of PG43_NG_SUB_N) if (w && v.indexOf(w) >= 0) return { kind: "word" };
  return null;
}
// PG43-NG-END

const PG43_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

async function pg43Hash(secret) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(secret)));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
// 戻り値: "ok"（一致）／ "none"（未登録）／ "mismatch"
async function pg43AuthState(env, id, secret) {
  const raw = await env.RANK_KV.get("a:" + id);
  if (!raw) return "none";
  if (!/^[A-Za-z0-9_-]{24,64}$/.test(String(secret || ""))) return "mismatch";
  let rec = null;
  try { rec = JSON.parse(raw); } catch (e) { return "mismatch"; }
  return rec && rec.h === await pg43Hash(secret) ? "ok" : "mismatch";
}
function pg43Exclude(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map(x => String(x)).filter(x => PG43_ID_RE.test(x)))].slice(0, 200);
}
function pg43Snapshot(v, max) {
  const t = String(v == null ? "" : v).slice(0, max);
  const hit = pg43CheckText(t);
  return hit && hit.kind === "personal" ? "[個人情報らしい文字列のため保存しませんでした]" : t;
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
      if (pg43CheckText(name)) return json({ ok: false, err: "ng name" }, 400); // v43: 既存記録はそのまま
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
      if (pg43CheckText(name)) return json({ ok: false, err: "ng name" }, 400); // v43
      const exclude = pg43Exclude(b.exclude); // v43: ブロック中のID（応答には出さない）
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
      const rec = { clientId, peerId, name, ts, hb: now, exclude };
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
      let myExclude = [];
      try {
        const me = JSON.parse(myRaw);
        if (me && me.ts) myTs = me.ts;
        if (me) myExclude = pg43Exclude(me.exclude);
      } catch (e) { /* 壊れた自分の記録は現在時刻を基準にする */ }
      const list = await env.RANK_KV.list({ prefix: "l:", limit: 1000 });
      let best = null;
      for (const k of list.keys) {
        const raw = await env.RANK_KV.get(k.name);
        if (!raw) continue;
        let e;
        try { e = JSON.parse(raw); } catch (err) { continue; }
        if (!e || e.clientId === clientId || !e.peerId) continue;
        // v43: ブロックは両方向とも成立させない（相手の待機も消さない）
        if (myExclude.indexOf(e.clientId) >= 0) continue;
        if (pg43Exclude(e.exclude).indexOf(clientId) >= 0) continue;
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


    // ---- 安全対策（v43）: 削除用の初回登録／通報／削除 ----
    if (request.method === "POST" && url.pathname === "/auth") {
      let b;
      try { b = await request.json(); } catch (e) { return json({ ok: false, err: "bad json" }, 400); }
      const id = String(b.id || "");
      if (!PG43_ID_RE.test(id)) return json({ ok: false, err: "bad id" }, 400);
      if (!/^[A-Za-z0-9_-]{24,64}$/.test(String(b.secret || ""))) return json({ ok: false, err: "bad secret" }, 400);
      const state = await pg43AuthState(env, id, b.secret);
      if (state === "mismatch") return json({ ok: false, err: "auth mismatch" }, 403);
      if (state === "none") {
        await env.RANK_KV.put("a:" + id, JSON.stringify({ h: await pg43Hash(b.secret), ts: Date.now() }));
      }
      return json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === "/report") {
      let b;
      try { b = await request.json(); } catch (e) { return json({ ok: false, err: "bad json" }, 400); }
      const id = String(b.id || "");
      if (!PG43_ID_RE.test(id)) return json({ ok: false, err: "bad id" }, 400);
      const targetId = String(b.targetId || "");
      if (targetId && !PG43_ID_RE.test(targetId)) return json({ ok: false, err: "bad targetId" }, 400);
      if (["name", "words", "other"].indexOf(b.reason) < 0) return json({ ok: false, err: "bad reason" }, 400);
      // 登録済みのIDは秘密の一致を要求する（他人のIDを騙った通報を防ぐ）
      if (await pg43AuthState(env, id, b.secret) === "mismatch") return json({ ok: false, err: "auth mismatch" }, 403);
      const now = Date.now();
      const rrRaw = await env.RANK_KV.get("rr:" + id);
      if (rrRaw) {
        try { if (now - (JSON.parse(rrRaw).ts || 0) < 60000) return json({ ok: false, err: "too fast" }, 429); }
        catch (e) { /* 壊れた記録は無視 */ }
      }
      const rec = {
        reporterId: id, targetId: targetId || null, reason: b.reason,
        name: pg43Snapshot(b.name, 12),
        words: (Array.isArray(b.words) ? b.words : []).slice(0, 3).map(w => pg43Snapshot(w, 60)),
        ts: now,
      };
      await env.RANK_KV.put("r:" + now + "-" + crypto.randomUUID().slice(0, 8),
        JSON.stringify(rec), { expirationTtl: 90 * 24 * 3600 });
      await env.RANK_KV.put("rr:" + id, JSON.stringify({ ts: now }), { expirationTtl: 3600 });
      return json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === "/delete") {
      let b;
      try { b = await request.json(); } catch (e) { return json({ ok: false, err: "bad json" }, 400); }
      const id = String(b.id || "");
      if (!PG43_ID_RE.test(id)) return json({ ok: false, err: "bad id" }, 400);
      // IDは対戦相手にも見えるため、秘密のハッシュが一致した本人だけが消せる
      if (await pg43AuthState(env, id, b.secret) !== "ok") return json({ ok: false, err: "auth required" }, 403);
      for (const prefix of ["p:", "l:", "c:", "rr:", "a:"]) await env.RANK_KV.delete(prefix + id);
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
