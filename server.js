import * as cheerio from "cheerio";

// ExpressとPI依存(body-parser -> iconv-lite)がCloudflare Workersのバンドルと
// 衝突する既知の問題があるため、Expressは使わずFetch APIベースの最小限の
// ルーター/req-resシムを自前で用意する。ハンドラの書き方(req.body / res.json など)は
// Express時代とほぼ同じにして、既存ロジックへの変更を最小限にしている。
const routes = [];
function get(path, handler) {
  routes.push({ method: "GET", path, handler });
}
function post(path, handler) {
  routes.push({ method: "POST", path, handler });
}
function createRes() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  let statusCode = 200;
  const res = {
    status(code) {
      statusCode = code;
      return res;
    },
    json(obj) {
      resolve(
        new Response(JSON.stringify(obj), {
          status: statusCode,
          headers: { "content-type": "application/json; charset=utf-8" },
        })
      );
    },
  };
  return { res, promise };
}

// ---- エラー応答 ----
// 例外の中身(Notion APIのエラー本文や内部の例外メッセージ)をそのまま利用者に返すと、
// 内部構成の手がかりを外部に漏らしてしまう。詳細はサーバーログ(console.error)にだけ残し、
// 利用者には一般的な文言を返す。PublicErrorは「利用者に見せてよい文言」だけを運ぶための例外。
class PublicError extends Error {}

function fail(res, e, fallback) {
  console.error(e);
  const message = e instanceof PublicError ? e.message : fallback;
  res.status(500).json({ ok: false, error: message });
}

if (!process.env.NOTION_TOKEN) {
  console.warn(
    "[警告] NOTION_TOKEN が設定されていません。`wrangler secret put NOTION_TOKEN` で設定してください(ローカル開発時は .dev.vars ファイルでも可)。"
  );
}

const DATABASE_ID = process.env.NOTION_DATABASE_ID;
const NOTION_VERSION = "2022-06-28";

// ---- 検索履歴(Cloudflare KVにサーバー側保存。全端末で共通の履歴になる) ----
const HISTORY_MAX = 30;
const HISTORY_KV_KEYS = { url: "history:url", list: "history:list", timetable: "history:timetable" };

async function loadHistoryKV(env, kind) {
  if (!env.HISTORY_KV) return [];
  const arr = await env.HISTORY_KV.get(HISTORY_KV_KEYS[kind], "json");
  return Array.isArray(arr) ? arr : [];
}

async function saveHistoryKV(env, kind, list) {
  if (!env.HISTORY_KV) return;
  await env.HISTORY_KV.put(HISTORY_KV_KEYS[kind], JSON.stringify(list.slice(0, HISTORY_MAX)));
}

// @notionhq/client SDKがCloudflare Workers上で原因不明のエラー
// ("Cannot read properties of undefined (reading 'call')")を起こすため、
// SDKを使わずNotionのREST APIを直接fetchで呼び出す(利用箇所はデータベース照会1箇所のみ)。
async function notionDatabaseQuery(cursor) {
  const resp = await fetch(`https://api.notion.com/v1/databases/${DATABASE_ID}/query`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.NOTION_TOKEN}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(cursor ? { start_cursor: cursor, page_size: 100 } : { page_size: 100 }),
  });
  if (!resp.ok) {
    // エラー本文はログにだけ残し、利用者にはHTTPステータスまでを伝える
    const errText = await resp.text().catch(() => "");
    console.error(`Notion API エラー (HTTP ${resp.status}): ${errText}`);
    throw new PublicError(`Notion API エラー (HTTP ${resp.status})`);
  }
  return resp.json();
}

// グループ名のみ(+レギュ確認日+備考)でNotionに新規ページを作成する
async function notionCreateGroupPage(name, checkedDate, note) {
  const resp = await fetch(`https://api.notion.com/v1/pages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.NOTION_TOKEN}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      parent: { database_id: DATABASE_ID },
      properties: {
        "グループ名": { title: [{ text: { content: name } }] },
        "レギュ確認日": { date: { start: checkedDate } },
        "備考": { rich_text: [{ text: { content: note } }] },
      },
    }),
  });
  if (!resp.ok) {
    // エラー本文はログにだけ残し、利用者にはHTTPステータスまでを伝える
    const errText = await resp.text().catch(() => "");
    console.error(`Notion API エラー (HTTP ${resp.status}): ${errText}`);
    throw new PublicError(`Notion API エラー (HTTP ${resp.status})`);
  }
  return resp.json();
}

// ---- Notion DB キャッシュ ----
let groupCache = [];
let lastFetched = 0;
let isRefreshing = false;
const CACHE_TTL_MS = 10 * 60 * 1000; // 10分

function extractPlainText(richTextArray) {
  if (!Array.isArray(richTextArray)) return "";
  return richTextArray.map((rt) => rt.plain_text || "").join("");
}

function pageToGroup(page) {
  const props = page.properties || {};

  const name = props["グループ名"]?.title
    ? extractPlainText(props["グループ名"].title)
    : "";
  const reading = props["グループ名（読み方）"]?.rich_text
    ? extractPlainText(props["グループ名（読み方）"].rich_text)
    : "";
  const photo = props["静止画"]?.select?.name || "";
  const video = props["動画"]?.select?.name || "";
  const note = props["備考"]?.rich_text
    ? extractPlainText(props["備考"].rich_text)
    : "";
  const xLink = props["公式Xリンク"]?.url || "";
  const checkedDate = props["レギュ確認日"]?.date?.start || "";
  const needsPostConfirm = !!props["掲載確認"]?.checkbox;
  const source1 =
    (props["ソース1"]?.rich_text &&
      extractPlainText(props["ソース1"].rich_text)) ||
    props["ソース1"]?.url ||
    "";
  const source2 =
    (props["ソース2"]?.rich_text &&
      extractPlainText(props["ソース2"].rich_text)) ||
    props["ソース2"]?.url ||
    "";
  // 「UPDANCE Lily-Team A-」のような、チケットページ上での表記ゆれを吸収するための別名欄。
  // 改行・「、」「,」「/」区切りで複数登録できる。
  const aliasesRaw = props["別名"]?.rich_text
    ? extractPlainText(props["別名"].rich_text)
    : "";
  const aliases = aliasesRaw
    .split(/[\n、,\/]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    name: name.trim(),
    reading: reading.trim(),
    photo,
    video,
    note,
    xLink,
    checkedDate,
    source1,
    source2,
    aliases,
    needsPostConfirm,
    pageUrl: page.url,
  };
}

async function fetchAllGroups() {
  const groups = [];
  let cursor = undefined;

  do {
    const res = await notionDatabaseQuery(cursor);

    for (const page of res.results) {
      const g = pageToGroup(page);
      if (g.name) groups.push(g);
    }

    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);

  return groups;
}

const GROUPS_KV_KEY = "cache:groups"; // 全拠点で共有するDBキャッシュ(Cloudflare KV)
const LOCAL_CACHE_TTL_MS = 60 * 1000; // このインスタンス内だけの高速パス用キャッシュ(短め: 1分)

async function getGroups(forceRefresh = false, env = null) {
  const now = Date.now();

  // 明示的な再取得(「DBを再取得」ボタン)は、実際に新しいデータを取り終わるまで待ち、
  // 全拠点で共有しているKVにも書き込む(これをしないと、別の拠点が古いキャッシュのままになる)
  if (forceRefresh) {
    groupCache = await fetchAllGroups();
    lastFetched = Date.now();
    isRefreshing = false;
    if (env && env.HISTORY_KV) {
      await env.HISTORY_KV
        .put(GROUPS_KV_KEY, JSON.stringify({ groups: groupCache, fetchedAt: lastFetched }))
        .catch((e) => console.error("KVへのグループキャッシュ保存に失敗しました:", e));
    }
    return groupCache;
  }

  // このインスタンス内のキャッシュがまだ新しければ、KVへの往復を省いてそのまま返す
  if (groupCache.length > 0 && now - lastFetched <= LOCAL_CACHE_TTL_MS) {
    return groupCache;
  }

  // Cloudflare Workersは世界中の複数拠点で動いており、モジュール変数(groupCache)は
  // 拠点ごとに別々になる。そのため、まず全拠点で共有しているKVを確認してから
  // 必要な場合だけNotionに問い合わせる。
  if (env && env.HISTORY_KV) {
    try {
      const kvData = await env.HISTORY_KV.get(GROUPS_KV_KEY, "json");
      if (kvData && Array.isArray(kvData.groups) && kvData.groups.length > 0) {
        groupCache = kvData.groups;
        lastFetched = kvData.fetchedAt || now;

        const kvIsStale = now - lastFetched > CACHE_TTL_MS;
        if (kvIsStale && !isRefreshing) {
          // KV側も期限切れ: 古いデータを即座に返しつつ、裏側で更新する(stale-while-revalidate)
          isRefreshing = true;
          fetchAllGroups()
            .then(async (fresh) => {
              groupCache = fresh;
              lastFetched = Date.now();
              if (env.HISTORY_KV) {
                await env.HISTORY_KV
                  .put(GROUPS_KV_KEY, JSON.stringify({ groups: fresh, fetchedAt: lastFetched }))
                  .catch((e) => console.error("KVへのグループキャッシュ保存に失敗しました:", e));
              }
            })
            .catch((e) => console.error("バックグラウンドでのDB再取得に失敗しました:", e))
            .finally(() => {
              isRefreshing = false;
            });
        }
        return groupCache;
      }
    } catch (e) {
      console.error("KVからのグループキャッシュ取得に失敗しました:", e);
    }
  }

  // KVにも無い(初回起動時など)場合は、待つしかない
  groupCache = await fetchAllGroups();
  lastFetched = now;
  if (env && env.HISTORY_KV) {
    await env.HISTORY_KV
      .put(GROUPS_KV_KEY, JSON.stringify({ groups: groupCache, fetchedAt: lastFetched }))
      .catch((e) => console.error("KVへのグループキャッシュ保存に失敗しました:", e));
  }
  return groupCache;
}

// ---- グループ名リスト照合用のヘルパー ----

function normalizeStr(s) {
  return (s || "")
    .normalize("NFKC")
    // カーブクォート(スマートクォート)をストレートクォートに統一。
    // NotionやWord等で自動置換されがちな "'" "'" "“" "”" は、
    // NFKC正規化では素の ' " に変換されないため、ここで個別に吸収する。
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201F\u2033]/g, '"')
    .trim();
}

// 改行、スラッシュ(前後スペース有無どちらも)、「、」「・」で分割する
// (スペースなしのスラッシュを含む名前は splitGroupList の時点では一旦壊れるが、
//  mergeKnownSplitNames で DB の実名と突き合わせて復元する)
function splitGroupList(text) {
  return text
    .split(/\r?\n/)
    .flatMap((line) => line.split(/[\/、・]/))
    .map((s) => normalizeStr(s))
    .filter(Boolean);
}

// "LilyS/ash" のように区切り文字と同じ記号を含むDB登録名が、分割によって
// "LilyS" "ash" のように壊れてしまった場合に、DBの実名と突き合わせて復元する
function mergeKnownSplitNames(tokens, groups) {
  if (!tokens || tokens.length < 2) return tokens || [];
  const dbNameSet = new Set(groups.map((g) => normalizeStr(g.name).toLowerCase()));
  const separators = ["/", "、", "・"];
  const result = [];
  let i = 0;
  while (i < tokens.length) {
    let merged = null;
    if (i + 1 < tokens.length) {
      for (const sep of separators) {
        const combined = `${tokens[i]}${sep}${tokens[i + 1]}`;
        if (dbNameSet.has(normalizeStr(combined).toLowerCase())) {
          merged = combined;
          break;
        }
      }
    }
    if (merged) {
      result.push(merged);
      i += 2;
    } else {
      result.push(tokens[i]);
      i += 1;
    }
  }
  return result;
}

// グループ名・読み仮名・別名の索引を1回だけ作る(正規化も1回だけ計算しておく)
// 別名照合用のゆるい比較キー。スペース・ハイフン・中黒・ピリオド等の有無や種類の違いを無視する。
// 例: Notionの別名「UPDANCE Lily-Team A-」と、チケットサイト上の「UPDANCE Lily TeamA」を同じものとみなす。
function aliasKey(s) {
  return normalizeStr(s)
    .toLowerCase()
    .replace(/[\s\-\u2010-\u2015\u2212_\u30FB\uFF65\u00B7.]/g, "");
}

function buildGroupIndex(groups) {
  const byName = new Map();
  const byNameNoSpace = new Map();
  const byReading = new Map();
  const byAlias = new Map();
  const normalized = [];

  for (const g of groups) {
    const normName = normalizeStr(g.name).toLowerCase();
    if (normName && !byName.has(normName)) byName.set(normName, g);

    const noSpaceName = normName.replace(/\s+/g, "");
    if (noSpaceName && !byNameNoSpace.has(noSpaceName)) byNameNoSpace.set(noSpaceName, g);

    if (g.reading) {
      const normReading = normalizeStr(g.reading).toLowerCase();
      if (normReading && !byReading.has(normReading)) byReading.set(normReading, g);
    }

    if (g.aliases && g.aliases.length) {
      for (const alias of g.aliases) {
        const key = aliasKey(alias);
        if (key && !byAlias.has(key)) byAlias.set(key, g);
      }
    }

    normalized.push({ group: g, normName });
  }

  return { byName, byNameNoSpace, byReading, byAlias, normalized };
}

// "かすみ草とステラ 1期生" "かすみ草とステラ(1期生)" のような「◯期生」の指定を取り除いて、
// 無印のグループ名に寄せるためのヘルパー
function stripGenerationSuffix(normToken) {
  return normToken.replace(/\s*\(?\d+期生\)?\s*$/, "").trim();
}

// ---- 「もしかして」候補用: 編集距離ベースの類似度 ----

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] =
        a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

function similarity(a, b) {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

// 完全一致しなかった時だけ、8割以上似ている候補を最大2件まで探す
// (短すぎる文字列は誤爆しやすいので対象外にする)
function findSuggestions(normToken, index, limit = 2, threshold = 0.8) {
  if (normToken.length < 3) return [];
  const scored = [];
  for (const entry of index.normalized) {
    if (entry.normName.length < 3) continue;
    const sim = similarity(normToken, entry.normName);
    if (sim >= threshold) scored.push({ name: entry.group.name, sim });
  }
  scored.sort((a, b) => b.sim - a.sim);
  const seen = new Set();
  const result = [];
  for (const s of scored) {
    if (seen.has(s.name)) continue;
    seen.add(s.name);
    result.push(s.name);
    if (result.length >= limit) break;
  }
  return result;
}

function matchListAgainstGroups(tokens, groups, options = {}) {
  const dedupe = options.dedupe !== false; // 既定は従来通り重複除去あり(グループ名リスト照合用)
  const index = buildGroupIndex(groups); // ここで1回だけDBを走査
  const results = [];
  const notFound = [];

  tokens.forEach((token, orderIndex) => {
    const normToken = normalizeStr(token).toLowerCase();
    if (!normToken) return;

    // 1) 「◯期生」の指定があれば、それを取り除いて無印グループに一致させる(最優先)
    //    ("かすみ草とステラ(1期生)" のように、そのままDBに存在するサブグループ名でも
    //     常に無印の方を優先する)
    let match = null;
    let matchType = "exact";
    const generationStripped = stripGenerationSuffix(normToken);
    const hasGenerationSuffix = generationStripped && generationStripped !== normToken;
    if (hasGenerationSuffix) {
      match =
        index.byName.get(generationStripped) ||
        index.byNameNoSpace.get(generationStripped.replace(/\s+/g, ""));
      matchType = "exact-base";
    }

    // 2) グループ名との完全一致(索引を引くだけ)
    if (!match) {
      match = index.byName.get(normToken);
      matchType = "exact";
    }

    // 2b) 別名(Notionの「別名」欄に登録した表記ゆれ)との完全一致
    //     例: 「UPDANCE Lily-Team A-」を「UPDANCE Lily」として登録しておく
    if (!match) {
      match = index.byAlias.get(aliasKey(normToken));
      matchType = "exact-alias";
    }

    // 3) 読み仮名との完全一致(索引を引くだけ)
    if (!match) {
      match = index.byReading.get(normToken);
      matchType = "exact-reading";
    }

    // 4) スペースの有無を無視した完全一致(例: "Lily S/ash" ↔ "LilyS/ash")
    if (!match) {
      match = index.byNameNoSpace.get(normToken.replace(/\s+/g, ""));
      matchType = "exact-nospace";
    }

    // 5) 部分一致(表記ゆれ対応のフォールバック。正規化済みの名前を使うので再計算はしない)
    if (!match) {
      const found = index.normalized.find(
        (entry) =>
          entry.normName.length >= 2 &&
          normToken.length >= 2 &&
          (entry.normName.includes(normToken) || normToken.includes(entry.normName))
      );
      if (found) match = found.group;
      matchType = "fuzzy";
    }

    if (match) {
      // 別名一致の場合、DBの正式名に統一すると「UPDANCE Lily-Team A-」「-Team B-」のような
      // タイムテーブル上での区別が失われてしまう。レギュ情報(静止画/動画/備考等)はDBのものを
      // 使いつつ、表示名だけは元のトークン(ページ/シート上の実際の表記)を残す。
      const displayName = matchType === "exact-alias" ? token.trim() : match.name;
      results.push({ ...match, name: displayName, query: token, matchType, pagePos: orderIndex });
    } else {
      notFound.push({
        name: token,
        pagePos: orderIndex,
        suggestions: findSuggestions(normToken, index),
      });
    }
  });

  // 重複除去(元の入力に同じ名前が複数回出てきた場合のみ、最初の1件を採用)。
  // 判定はDB照合先の名前(r.name)ではなく元の入力トークン(r.query)で行う。
  // 表記ゆれ許容の部分一致(fuzzyマッチ)により、別々の出演者がたまたま同じDBレコードに
  // 一致することがあり、r.nameで判定すると別人なのに片方が消えてしまうため。
  // dedupe:false の場合(タイムテーブル取り込みなど)は、同じ出演者が複数の時間帯・
  // ステージに出演することがあるため、重複除去自体を行わない。
  let unique = results;
  if (dedupe) {
    const seen = new Set();
    unique = [];
    for (const r of results) {
      const tokenKey = normalizeStr(r.query).toLowerCase();
      if (!seen.has(tokenKey)) {
        seen.add(tokenKey);
        unique.push(r);
      }
    }
  }

  // 五十音順ではなく、入力した順番(=タイムテーブル順であることが多い)をそのまま保持する
  return { matched: unique, notFound };
}

// ---- API ----

// オフライン時にクライアント側でキャッシュして使うための、DB全件返却API
get("/api/groups", async (req, res, env) => {
  try {
    const groups = await getGroups(false, env);
    res.json({ ok: true, groups, dbTotal: groups.length, fetchedAt: Date.now() });
  } catch (e) {
    fail(res, e, "データベースの取得に失敗しました。時間をおいて再度お試しください。");
  }
});

post("/api/refresh", async (req, res, env) => {
  try {
    const groups = await getGroups(true, env);
    res.json({ ok: true, count: groups.length });
  } catch (e) {
    fail(res, e, "データベースの再取得に失敗しました。時間をおいて再度お試しください。");
  }
});

// 未登録グループを、グループ名のみでまとめてNotionに新規登録する
// (静止画/動画レギュは未設定のまま。確認日=登録日、備考="撮可チェックより"を自動で入れる)
post("/api/register-groups", async (req, res) => {
  try {
    const { names } = req.body || {};
    if (!Array.isArray(names) || names.length === 0) {
      return res.status(400).json({ ok: false, error: "登録するグループ名がありません" });
    }
    // 念のため上限を設ける(誤操作での大量登録防止)
    const targets = [...new Set(names.map((n) => String(n || "").trim()).filter(Boolean))].slice(0, 100);
    if (targets.length === 0) {
      return res.status(400).json({ ok: false, error: "登録するグループ名がありません" });
    }

    const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const note = "撮可チェックより";

    const results = [];
    for (const name of targets) {
      try {
        await notionCreateGroupPage(name, today, note);
        results.push({ name, ok: true });
      } catch (e) {
        console.error(e);
        results.push({ name, ok: false, error: e instanceof PublicError ? e.message : "登録に失敗しました" });
      }
    }

    // 登録内容が反映されるよう、次回のDB取得時にキャッシュを強制更新させる
    lastFetched = 0;

    const successCount = results.filter((r) => r.ok).length;
    res.json({ ok: true, successCount, results });
  } catch (e) {
    fail(res, e, "Notionへの登録に失敗しました。時間をおいて再度お試しください。");
  }
});

// ---- 共有リンク(今見ている照合結果のスナップショットを保存し、短いIDで参照できるようにする) ----
// 専用KVは用意せず、既存のHISTORY_KVをキー接頭辞("share:")で使い回す。30日で自動的に失効する。
const SHARE_TTL_SECONDS = 60 * 60 * 24 * 30; // 30日

function generateShareId() {
  const chars = "abcdefghijkmnpqrstuvwxyzACDEFGHJKLMNPQRSTUVWXYZ23456789"; // 紛らわしい文字(0/O/l/1等)は除く
  // 共有リンクは「URLを知っている人だけが見られる」仕組みなので、IDは推測できない乱数で作る。
  // Math.random()は予測可能な疑似乱数のため使わず、暗号学的乱数(crypto.getRandomValues)を使う。
  // 256をchars.lengthで割り切れない分の偏りを避けるため、端数にあたる値は捨てて引き直す。
  const limit = 256 - (256 % chars.length);
  let id = "";
  while (id.length < 8) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    for (const b of bytes) {
      if (b >= limit) continue;
      id += chars[b % chars.length];
      if (id.length === 8) break;
    }
  }
  return id;
}

post("/api/share", async (req, res, env) => {
  try {
    if (!env.HISTORY_KV) {
      return res.status(500).json({ ok: false, error: "共有機能が利用できません(KVが未設定です)" });
    }
    const snapshot = req.body || {};
    if (!snapshot || !Array.isArray(snapshot.groups)) {
      return res.status(400).json({ ok: false, error: "共有するデータがありません" });
    }
    const id = generateShareId();
    await env.HISTORY_KV.put(`share:${id}`, JSON.stringify({ ...snapshot, sharedAt: Date.now() }), {
      expirationTtl: SHARE_TTL_SECONDS,
    });
    res.json({ ok: true, id });
  } catch (e) {
    fail(res, e, "共有リンクの処理に失敗しました。時間をおいて再度お試しください。");
  }
});

get("/api/share", async (req, res, env) => {
  try {
    if (!env.HISTORY_KV) {
      return res.status(500).json({ ok: false, error: "共有機能が利用できません(KVが未設定です)" });
    }
    const id = (req.query && req.query.id) || "";
    if (!id) {
      return res.status(400).json({ ok: false, error: "共有IDが指定されていません" });
    }
    const raw = await env.HISTORY_KV.get(`share:${id}`);
    if (!raw) {
      return res.status(404).json({ ok: false, error: "この共有リンクは見つかりませんでした(期限切れの可能性があります)" });
    }
    res.json({ ok: true, snapshot: JSON.parse(raw) });
  } catch (e) {
    fail(res, e, "共有リンクの処理に失敗しました。時間をおいて再度お試しください。");
  }
});


// ---- 当日のレギュ変更(この場限定編集)API ----
// 専用KVは用意せず、既存のHISTORY_KVをキー接頭辞("edits:")で使い回す。
// URLや貼り付けテキストはKVキーとして長すぎたり記号を含んだりするため、SHA-256でハッシュ化してから使う。
const EDITS_TTL_SECONDS = 60 * 60 * 24 * 30; // 30日

async function hashEditKey(key) {
  const enc = new TextEncoder().encode(String(key));
  const digest = await crypto.subtle.digest("SHA-256", enc);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

get("/api/edits", async (req, res, env) => {
  try {
    if (!env.HISTORY_KV) return res.json({ ok: true, edits: null });
    const key = (req.query && req.query.key) || "";
    if (!key) return res.status(400).json({ ok: false, error: "keyが指定されていません" });
    const hashed = await hashEditKey(key);
    const data = await env.HISTORY_KV.get(`edits:${hashed}`, "json");
    res.json({ ok: true, edits: data || null });
  } catch (e) {
    fail(res, e, "レギュ変更の読み込みに失敗しました。");
  }
});

post("/api/edits/set", async (req, res, env) => {
  try {
    if (!env.HISTORY_KV) return res.status(500).json({ ok: false, error: "この機能は利用できません(KVが未設定です)" });
    const { key, groupName, data } = req.body || {};
    if (!key || !groupName) return res.status(400).json({ ok: false, error: "必要な情報が不足しています" });
    const hashed = await hashEditKey(key);
    const kvKey = `edits:${hashed}`;
    const existing = (await env.HISTORY_KV.get(kvKey, "json")) || { groups: {} };
    existing.savedAt = Date.now();
    existing.groups[groupName] = data;
    await env.HISTORY_KV.put(kvKey, JSON.stringify(existing), { expirationTtl: EDITS_TTL_SECONDS });
    res.json({ ok: true });
  } catch (e) {
    fail(res, e, "レギュ変更の保存に失敗しました。");
  }
});

post("/api/edits/remove", async (req, res, env) => {
  try {
    if (!env.HISTORY_KV) return res.status(500).json({ ok: false, error: "この機能は利用できません(KVが未設定です)" });
    const { key, groupName } = req.body || {};
    if (!key || !groupName) return res.status(400).json({ ok: false, error: "必要な情報が不足しています" });
    const hashed = await hashEditKey(key);
    const kvKey = `edits:${hashed}`;
    const existing = await env.HISTORY_KV.get(kvKey, "json");
    if (existing && existing.groups) {
      delete existing.groups[groupName];
      if (Object.keys(existing.groups).length === 0) {
        await env.HISTORY_KV.delete(kvKey);
      } else {
        existing.savedAt = Date.now();
        await env.HISTORY_KV.put(kvKey, JSON.stringify(existing), { expirationTtl: EDITS_TTL_SECONDS });
      }
    }
    res.json({ ok: true });
  } catch (e) {
    fail(res, e, "レギュ変更の取り消しに失敗しました。");
  }
});

post("/api/edits/clear", async (req, res, env) => {
  try {
    if (!env.HISTORY_KV) return res.status(500).json({ ok: false, error: "この機能は利用できません(KVが未設定です)" });
    const { key } = req.body || {};
    if (!key) return res.status(400).json({ ok: false, error: "keyが指定されていません" });
    const hashed = await hashEditKey(key);
    await env.HISTORY_KV.delete(`edits:${hashed}`);
    res.json({ ok: true });
  } catch (e) {
    fail(res, e, "レギュ変更のリセットに失敗しました。");
  }
});

// ---- 見たい度(★0〜3)の保存 ----
// グループ名をキーにした全体共有の1つのマップとして保存する(URLごとではなく、常に共通)
const PRIORITIES_KV_KEY = "priorities:global";

get("/api/priorities", async (req, res, env) => {
  try {
    if (!env.HISTORY_KV) return res.json({ ok: true, priorities: {} });
    const data = await env.HISTORY_KV.get(PRIORITIES_KV_KEY, "json");
    res.json({ ok: true, priorities: data || {} });
  } catch (e) {
    fail(res, e, "★の読み込みに失敗しました。");
  }
});

post("/api/priorities/set", async (req, res, env) => {
  try {
    if (!env.HISTORY_KV) return res.status(500).json({ ok: false, error: "この機能は利用できません(KVが未設定です)" });
    const { name, level } = req.body || {};
    if (!name) return res.status(400).json({ ok: false, error: "nameが指定されていません" });
    const data = (await env.HISTORY_KV.get(PRIORITIES_KV_KEY, "json")) || {};
    if (level > 0) {
      data[name] = level;
    } else {
      delete data[name];
    }
    await env.HISTORY_KV.put(PRIORITIES_KV_KEY, JSON.stringify(data));
    res.json({ ok: true });
  } catch (e) {
    fail(res, e, "★の保存に失敗しました。");
  }
});

// ---- 検索履歴API(サーバー側=Cloudflare KVに保存。全端末で共通) ----
get("/api/history", async (req, res, env) => {
  try {
    const [url, list, timetable] = await Promise.all([
      loadHistoryKV(env, "url"),
      loadHistoryKV(env, "list"),
      loadHistoryKV(env, "timetable"),
    ]);
    res.json({ ok: true, url, list, timetable });
  } catch (e) {
    fail(res, e, "履歴の読み込みに失敗しました。");
  }
});

post("/api/history/add", async (req, res, env) => {
  try {
    const { kind, entry } = req.body || {};
    if (kind !== "url" && kind !== "list" && kind !== "timetable") {
      return res.status(400).json({ ok: false, error: "kindが不正です" });
    }
    if (!entry || typeof entry !== "object") {
      return res.status(400).json({ ok: false, error: "entryが不正です" });
    }
    const list = await loadHistoryKV(env, kind);
    const dedupeKey = kind === "list" ? entry.text : entry.url;
    const existing = list.find((it) => (kind === "list" ? it.text : it.url) === dedupeKey);
    const filtered = list.filter((it) => (kind === "list" ? it.text : it.url) !== dedupeKey);
    const mergedEntry = { ...entry };
    // order/stages/stageAssignment が明示的に送られなかった場合は、既存の保存済み値を引き継ぐ
    // (並べ替えやステージ分けが、通常の再検索のたびに消えてしまわないようにするため)
    const stickyFields = ["order", "stages", "stageAssignment", "extracted", "source"]; // extracted/source=画像から読み取ったタイムテーブル
    for (const field of stickyFields) {
      if (mergedEntry[field] === undefined && existing && existing[field]) {
        mergedEntry[field] = existing[field];
      }
    }
    filtered.unshift({ ...mergedEntry, ts: Date.now() });
    const capped = filtered.slice(0, HISTORY_MAX);
    await saveHistoryKV(env, kind, capped);
    res.json({ ok: true, list: capped });
  } catch (e) {
    fail(res, e, "履歴の保存に失敗しました。");
  }
});

post("/api/history/remove", async (req, res, env) => {
  try {
    const { kind, ts } = req.body || {};
    if (kind !== "url" && kind !== "list" && kind !== "timetable") {
      return res.status(400).json({ ok: false, error: "kindが不正です" });
    }
    const list = (await loadHistoryKV(env, kind)).filter((it) => it.ts !== ts);
    await saveHistoryKV(env, kind, list);
    res.json({ ok: true, list });
  } catch (e) {
    fail(res, e, "履歴の削除に失敗しました。");
  }
});

post("/api/history/clear", async (req, res, env) => {
  try {
    const { kind } = req.body || {};
    if (kind !== "url" && kind !== "list" && kind !== "timetable") {
      return res.status(400).json({ ok: false, error: "kindが不正です" });
    }
    await saveHistoryKV(env, kind, []);
    res.json({ ok: true, list: [] });
  } catch (e) {
    fail(res, e, "履歴の削除に失敗しました。");
  }
});

// ---- チケットサイト別: 出演者名の抽出ルール ----
// (DBに登録済みかどうかの判定に使うだけで、DB自体は書き換えない)

function splitPerformerLine(line) {
  // スペースあり(" / ")・なし("/")どちらのスラッシュ区切りにも対応。
  // "22/7" のようにスラッシュを含む名前は、この時点では一旦壊れるが、
  // mergeKnownSplitNames で DB の実名と突き合わせて復元する。
  return line
    .split(/\s*\/\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function extractTiget(rawText) {
  const lines = rawText.split("\n").map((l) => l.trim());

  // 「出演者」「出演」の後に "(敬称略、50音順)" のような補足が付くページにも対応する
  const isHeaderLine = (l) =>
    /^出演者?(\s*[\(（].*[\)）])?$/.test(l) || /^[【\[]出演(者)?[】\]]/.test(l);

  const headerIdx = lines.findIndex(isHeaderLine);
  if (headerIdx === -1) return [];

  const names = [];
  // 最初に確定した形式("numbered"=「1.グループ名」/ "slash"=スラッシュ区切り)を
  // 以後も使い続ける。無関係な行(主催者表記など)を誤って取り込まないため。
  let mode = null;

  for (let j = headerIdx + 1; j < lines.length; j++) {
    const line = lines[j];
    if (!line) {
      if (mode) break; // リスト開始後の空行で打ち切り
      continue;
    }

    const numberedMatch = line.match(/^\d+\.\s*(.+)$/);
    const additionalMatch = line.match(/^追加(出演)?[:：]\s*(.+)$/);

    if (mode === null) {
      if (numberedMatch) {
        mode = "numbered";
        names.push(numberedMatch[1].trim());
        continue;
      }
      if (additionalMatch) {
        mode = "slash";
        names.push(...splitPerformerLine(additionalMatch[2].trim()));
        continue;
      }
      if (line.includes("/")) {
        mode = "slash";
        names.push(...splitPerformerLine(line));
        continue;
      }
      // 見出し直後がどのパターンにも合わなければ抽出失敗として終了
      break;
    }

    if (mode === "numbered") {
      if (numberedMatch) {
        names.push(numberedMatch[1].trim());
        continue;
      }
      break; // 番号なし行が来たらリストの終わり
    }

    // mode === "slash"
    if (additionalMatch) {
      names.push(...splitPerformerLine(additionalMatch[2].trim()));
      continue;
    }
    if (/^[■●]/.test(line)) break;
    if (line.includes("/")) {
      names.push(...splitPerformerLine(line));
      continue;
    }
    break; // スラッシュを含まない行が来たらリストの終わり
  }

  return names;
}

function extractTicketDive(rawText, metaDesc) {
  // 1) meta description の【出演者】…パターンを優先(一番ノイズが少ない)
  const m = (metaDesc || "").match(/【出演者】([^【]+)/);
  if (m) return splitPerformerLine(m[1].trim());

  // 2) 本文の［出演者］見出しの次行にフォールバック
  const lines = rawText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/^[［\[]出演者[］\]]$/.test(lines[i].trim())) {
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim()) return splitPerformerLine(lines[j].trim());
      }
    }
  }
  return [];
}

function extractTicketVillage(rawText) {
  const markerRe = /[◾◻■□]?\s*出演(?:者)?\s*[:：]/;
  const lines = rawText.split("\n");
  const idx = lines.findIndex((l) => markerRe.test(l));
  if (idx === -1) return [];

  const collected = [];
  const firstLineRest = lines[idx].replace(markerRe, "").trim();
  if (firstLineRest) collected.push(firstLineRest);

  for (let j = idx + 1; j < lines.length; j++) {
    const line = lines[j].trim();
    if (!line) continue;
    if (/^[◾◻■□]/.test(line)) break; // 次の項目(◾時間 など)に到達したら終了
    collected.push(line);
  }

  const names = [];
  for (const line of collected) {
    // "第1弾：" "第2弾：" のような接頭辞を除去
    const cleaned = line.replace(/^第[0-9０-９]+弾\s*[:：]\s*/, "");
    names.push(...splitPerformerLine(cleaned));
  }
  return names;
}

function extractLivePocket(rawText) {
  // 概要の「出演者」ラベルの右側(または直後の行)に掲載されている想定
  const lines = rawText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "出演者") {
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim()) return splitPerformerLine(lines[j].trim());
      }
    }
    const inline = line.match(/^出演者\s*[:：]?\s*(.+)$/);
    if (inline && inline[1]) return splitPerformerLine(inline[1]);
  }
  return [];
}

function extractLtike(rawText) {
  // 「詳細」内の「出演：」以降、複数行にわたって続き、
  // 「※」で始まる注意書きなどに到達したら終了。
  // 「□：」のような回数区切りの記号だけの行は無視する。
  const lines = rawText.split("\n");
  const markerRe = /^出演\s*[:：]/;
  const idx = lines.findIndex((l) => markerRe.test(l.trim()));
  if (idx === -1) return [];

  const collected = [];
  for (let j = idx + 1; j < lines.length && collected.length < 400; j++) {
    const line = lines[j].trim();
    if (!line) continue;
    if (/^[※【]/.test(line)) break;
    if (/^-{3,}/.test(line)) break;
    const strippedForCheck = line.replace(/[:：]/g, "").trim();
    if (!/[a-zA-Z0-9ぁ-んァ-ヶー一-龠]/.test(strippedForCheck)) continue;
    collected.push(line);
  }

  const names = [];
  for (const line of collected) {
    names.push(...splitPerformerLine(line));
  }
  return names;
}

function extractCandidatesFromSite(hostname, rawText, metaDesc) {
  if (!hostname) return [];
  if (hostname === "livepocket.jp") return extractLivePocket(rawText);
  if (hostname === "ticketvillage.jp") return extractTicketVillage(rawText);
  if (hostname === "ticketdive.com") return extractTicketDive(rawText, metaDesc);
  if (hostname === "tiget.net") return extractTiget(rawText);
  if (hostname === "l-tike.com") return extractLtike(rawText);
  return [];
}

post("/api/lookup", async (req, res, env) => {
  const { url } = req.body || {};

  if (!url || !/^https?:\/\//i.test(url)) {
    return res.status(400).json({ ok: false, error: "有効なURLを入力してください" });
  }

  try {
    const pageResp = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      },
      redirect: "follow",
    });

    if (!pageResp.ok) {
      return res
        .status(400)
        .json({ ok: false, error: `ページ取得に失敗しました (HTTP ${pageResp.status})` });
    }

    const html = await pageResp.text();
    const $ = cheerio.load(html);
    $("script, style, noscript, template").remove();
    const pageText = $("body").text().replace(/\s+/g, " ");
    // 全角/半角(英数字・記号・スペース)を区別せず照合できるよう正規化
    const normPageText = normalizeStr(pageText);
    // スペースの有無だけが違う表記ゆれ(例: "SAI ²Rium" ↔ "SAI²Rium")を許容するための空白除去版
    const normPageTextNoSpace = normPageText.replace(/\s+/g, "");
    const rawText = $("body")
      .text()
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .join("\n");
    const metaDesc =
      $('meta[name="description"]').attr("content") ||
      $('meta[property="og:description"]').attr("content") ||
      "";
    const pageTitle = $("title").first().text().trim();
    const ogTitle = $('meta[property="og:title"]').attr("content") || "";
    let ogImage = $('meta[property="og:image"]').attr("content") || "";
    if (ogImage) {
      try {
        ogImage = new URL(ogImage, url).href; // 相対URLを絶対URLに解決
      } catch (e) {
        ogImage = "";
      }
    }

    // 日付らしき文字列をページ内から簡易的に検索(保証はできない)
    let eventDate = "";
    const dateMatch = rawText.match(
      /\d{4}[\/年]\s?\d{1,2}[\/月]\s?\d{1,2}日?(?:\([月火水木金土日]\))?/
    );
    if (dateMatch) eventDate = dateMatch[0];

    // 「会場：」「開催場所：」等のラベル近くから会場名を簡易的に取得(保証はできない)
    let venue = "";
    const venueLines = rawText.split("\n");
    for (let i = 0; i < venueLines.length; i++) {
      const m = venueLines[i].match(/^[◾◻■□]?\s*(?:会場|開催場所)\s*[:：]\s*(.*)$/);
      if (m) {
        venue = (m[1] || "").trim();
        if (!venue) {
          for (let j = i + 1; j < venueLines.length; j++) {
            if (venueLines[j].trim()) {
              venue = venueLines[j].trim();
              break;
            }
          }
        }
        break;
      }
    }

    const eventInfo = {
      title: ogTitle || pageTitle,
      image: ogImage,
      date: eventDate,
      venue,
    };

    let hostname = "";
    try {
      hostname = new URL(url).hostname.replace(/^www\./, "");
    } catch (e) {
      // ignore
    }

    const groups = await getGroups(false, env);
    const groupIndex = buildGroupIndex(groups);

    // グループ名がページ本文にそのまま含まれるかで判定(サイト構造に依存しない汎用方式)
    // ページ内で最初に登場する位置を記録し、その順番で並べる(タイムテーブル順に近づくことが多いため)
    const matched = [];
    for (const g of groups) {
      if (g.name && g.name.length >= 1) {
        const normName = normalizeStr(g.name);
        let pos = normPageText.indexOf(normName);
        if (pos === -1) {
          // スペースの有無だけが違う表記ゆれを許容(例: "SAI ²Rium" ↔ "SAI²Rium")
          const noSpaceName = normName.replace(/\s+/g, "");
          if (noSpaceName.length >= 2) {
            pos = normPageTextNoSpace.indexOf(noSpaceName); // 並び順用の概算位置
          }
        }
        // 別名(Notionの「別名」欄)でもページ内を検索する
        // 例: 「UPDANCE Lily-Team A-」「UPDANCE Lily-Team B-」を「UPDANCE Lily」の別名として登録しておく
        if (pos === -1 && g.aliases && g.aliases.length) {
          for (const alias of g.aliases) {
            const normAlias = normalizeStr(alias);
            if (!normAlias) continue;
            const aliasPos = normPageText.indexOf(normAlias);
            if (aliasPos !== -1) {
              pos = aliasPos;
              break;
            }
          }
        }
        if (pos !== -1) {
          matched.push({ ...g, _pos: pos });
        }
      }
    }

    // サイト別ルールでページ上の出演者名を抽出(DB未登録の拾い出しと、下の部分一致の除外判定に使う)
    const rawCandidates = extractCandidatesFromSite(hostname, rawText, metaDesc);
    const candidates = mergeKnownSplitNames(rawCandidates, groups);

    // 他のグループ名の一部としてしか登場しない短い名前は除外する。
    // 例: ページに「ワガママなラストノート」しか無いのに、その一部の「ラストノート」(別グループ)まで
    //     一致してしまうのを防ぐ。「ラストノート」単独の表記がページ内に別にあれば残す。
    const occurrenceSpans = (needle) => {
      const spans = [];
      if (!needle) return spans;
      let i = normPageText.indexOf(needle);
      while (i !== -1) {
        spans.push([i, i + needle.length]);
        i = normPageText.indexOf(needle, i + 1);
      }
      return spans;
    };
    const longerNames = [
      ...matched.map((m) => normalizeStr(m.name)),
      // 抽出ミスで複数名が1行につながった候補が他の名前を消してしまわないよう、名前らしい長さのものだけ使う
      ...candidates.map((c) => normalizeStr(c)).filter((c) => c.length <= 40 && !/[\/／、,]/.test(c)),
    ];
    const uniqueLongerNames = [...new Set(longerNames)].filter(Boolean);
    const spansByName = new Map(uniqueLongerNames.map((n) => [n, occurrenceSpans(n)]));
    const isOnlyInsideLongerName = (m) => {
      const name = normalizeStr(m.name);
      const spans = spansByName.get(name) || occurrenceSpans(name);
      if (spans.length === 0) return false; // 空白違い・別名で見つかったものは判定しない
      return spans.every(([s, e]) =>
        uniqueLongerNames.some(
          (other) =>
            other.length > name.length &&
            other.includes(name) &&
            (spansByName.get(other) || []).some(([os, oe]) => os <= s && e <= oe)
        )
      );
    };
    for (let i = matched.length - 1; i >= 0; i--) {
      if (isOnlyInsideLongerName(matched[i])) matched.splice(i, 1);
    }

    matched.sort((a, b) => a._pos - b._pos);

    // 重複除去(同名グループが複数レコードある場合は、ページ内で先に出現した1件を採用)
    // name をキーにした Map にしておき、「◯期生」付き候補で見つかった場合に
    // 無印グループの重複表示を後から差し替えられるようにする
    const uniqueMap = new Map();
    for (const m of matched) {
      if (!uniqueMap.has(m.name)) {
        const { _pos, ...rest } = m;
        uniqueMap.set(m.name, { ...rest, pagePos: _pos });
      }
    }

    // サイト別ルールで抽出したページ上の出演者名(上で抽出済み)のうち、DB未登録のものだけ拾う(DBは変更しない)
    const dbNameSet = new Set(groups.map((g) => normalizeStr(g.name).toLowerCase()));
    const dbNameSetNoSpace = new Set(
      groups.map((g) => normalizeStr(g.name).toLowerCase().replace(/\s+/g, ""))
    );
    // 別名(Notionの「別名」欄)の索引(正規化した別名 → グループ本体)
    const dbAliasMap = new Map();
    for (const g of groups) {
      if (!g.aliases) continue;
      for (const alias of g.aliases) {
        const key = aliasKey(alias);
        if (key && !dbAliasMap.has(key)) dbAliasMap.set(key, g);
      }
    }
    const unknownOnPage = [];
    const seenCandidate = new Set();
    for (const c of candidates) {
      const norm = normalizeStr(c).toLowerCase();
      if (!norm || seenCandidate.has(norm)) continue;
      seenCandidate.add(norm);
      if (dbNameSet.has(norm) || dbNameSetNoSpace.has(norm.replace(/\s+/g, ""))) continue; // すでに matched 側に入っている

      const pos = normPageText.indexOf(normalizeStr(c));
      const pagePos = pos === -1 ? Number.MAX_SAFE_INTEGER : pos;

      // 別名(Notionの「別名」欄)に一致する場合、ページ全体からの検索(1件にまとまってしまう)
      // ではなく、この候補(例: 「UPDANCE Lily-Team A-」)の表記そのままで1件のカードにする。
      // 同じグループの別名違いが複数ページに出てきても、それぞれ別々に表示できるようにするため。
      const aliasGroup = dbAliasMap.get(aliasKey(norm));
      if (aliasGroup) {
        uniqueMap.delete(aliasGroup.name); // ページ全体検索で先に登録された「まとめ」表示があれば消す
        uniqueMap.set(c, { ...aliasGroup, name: c, pagePos });
        continue;
      }

      // 「かすみ草とステラ 4期生」のように「◯期生」付きで、無印の方がDBにある場合は、
      // 無印グループ単体の表示は消し、このサフィックス付き表示名で1件にまとめる
      const stripped = stripGenerationSuffix(norm);
      const hasGenerationSuffix = stripped && stripped !== norm;
      const baseGroup = hasGenerationSuffix
        ? groupIndex.byName.get(stripped) ||
          groupIndex.byNameNoSpace.get(stripped.replace(/\s+/g, ""))
        : null;

      if (baseGroup) {
        uniqueMap.delete(baseGroup.name);
        uniqueMap.set(c, { ...baseGroup, name: c, pagePos });
      } else {
        unknownOnPage.push({ name: c, pagePos, suggestions: findSuggestions(norm, groupIndex) });
      }
    }
    unknownOnPage.sort((a, b) => a.pagePos - b.pagePos);

    const unique = Array.from(uniqueMap.values()).sort((a, b) => a.pagePos - b.pagePos);

    res.json({
      ok: true,
      url,
      pageTitle,
      eventInfo,
      matchedCount: unique.length,
      groups: unique,
      dbTotal: groups.length,
      unknownOnPage,
      siteRuleApplied: candidates.length > 0,
    });
  } catch (e) {
    fail(res, e, "ページの取得または照合に失敗しました。URLをご確認のうえ、時間をおいて再度お試しください。");
  }
});

post("/api/lookup-list", async (req, res, env) => {
  const { text } = req.body || {};

  if (!text || !text.trim()) {
    return res.status(400).json({ ok: false, error: "グループ名を入力してください" });
  }

  try {
    const tokens = splitGroupList(text);

    if (tokens.length === 0) {
      return res.status(400).json({ ok: false, error: "グループ名を認識できませんでした" });
    }

    const groups = await getGroups(false, env);
    const mergedTokens = mergeKnownSplitNames(tokens, groups);
    const { matched, notFound } = matchListAgainstGroups(mergedTokens, groups);

    res.json({
      ok: true,
      tokenCount: mergedTokens.length,
      matchedCount: matched.length,
      groups: matched,
      notFound,
      dbTotal: groups.length,
    });
  } catch (e) {
    fail(res, e, "照合に失敗しました。時間をおいて再度お試しください。");
  }
});

// ---- タイムテーブル取り込み(マージセルのGoogleスプレッドシート) ----

// RFC4180準拠の簡易CSVパーサー(ダブルクォート内のカンマ・改行・エスケープ("")に対応)
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
      continue;
    }
    if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (c === "\r") {
      // 無視(直後の\nで改行と判定)
    } else {
      field += c;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// タイムテーブル形式: 1行目=イベントタイトル(全列結合), 2行目=見出し行
// (1列目「時間」+ ステージごとに2列(時間帯セル・出演者名セル)がペアで続く)
// 3行目以降が実データ。同じ出演枠が5分刻みで複数行に渡って続くので、
// (時間帯, 出演者名)の組が直前行と同じ場合はスキップして重複を除去する。
function parseTimetableCsv(rows) {
  const eventTitle = (rows[0] && rows[0][0]) ? String(rows[0][0]).trim() : "";
  const headerRow = rows[1] || [];

  const stageDefs = [];
  for (let c = 1; c < headerRow.length; c += 2) {
    const name = String(headerRow[c] || headerRow[c + 1] || "").trim();
    if (name) stageDefs.push({ col: c, name });
  }

  const stages = stageDefs.map((s) => ({ name: s.name, col: s.col, performers: [] }));
  const lastSeen = new Map(); // col -> 直前の "時間帯__名前"
  const timeLabelPattern = /^\d{1,2}:\d{2}$/; // "10:00" のような時刻形式
  // "11:15\n~11:45" / "11:15〜11:45" / "11:15-11:45" など、区切りの書き方の揺れを吸収する
  const rangePattern = /(\d{1,2})\s*[:：]\s*(\d{2})\s*[-~〜～–−ー]\s*(\d{1,2})\s*[:：]\s*(\d{2})/;
  const toMin = (h, m) => parseInt(h, 10) * 60 + parseInt(m, 10);
  const fmt = (mins) => `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, "0")}`;
  let minStart = Infinity;
  let maxEnd = -Infinity;

  // 結合セルのCSVでは、出演枠の名前は「枠の最初の行」にしか入らない。
  // 枠の開始行がA列の時刻目盛り(15分ごと等)の行とは限らないため、全行を対象にする。
  for (let r = 2; r < rows.length; r++) {
    const row = rows[r];
    if (!row) continue;
    const labelCell = String(row[0] || "").trim();
    const isLabelRow = timeLabelPattern.test(labelCell);

    for (const stage of stages) {
      const rawRange = String(row[stage.col] || "").trim();
      const name = String(row[stage.col + 1] || "").trim();
      if (!name) continue;
      const rm = rawRange.match(rangePattern);
      // 見出し行(「時刻」「出演者/出演団体」)や末尾の注釈行は、時刻の範囲を持たず目盛り行でもないのでスキップ
      if (!rm && !isLabelRow) continue;
      if (/comming\s*soon/i.test(name)) continue; // 未発表枠は除外
      let timeRange = rawRange;
      if (rm) {
        const a = toMin(rm[1], rm[2]);
        const b = toMin(rm[3], rm[4]);
        timeRange = `${fmt(a)}-${fmt(b)}`;
        if (a < minStart) minStart = a;
        if (b > maxEnd) maxEnd = b;
      }
      const key = `${timeRange}__${name}`;
      if (lastSeen.get(stage.col) === key) continue; // 同じ出演枠の連続行(5分刻み)をスキップ
      lastSeen.set(stage.col, key);
      stage.performers.push({ name, timeRange });
    }
  }

  // 時間軸は、最初の開始〜最後の終了までを5分刻みで作る(元のシートと同じ粒度)
  const timeSlots = [];
  if (Number.isFinite(minStart) && Number.isFinite(maxEnd)) {
    for (let t = Math.floor(minStart / 5) * 5; t <= maxEnd; t += 5) timeSlots.push(fmt(t));
  }

  return {
    eventTitle,
    stages: stages.map((s) => ({ name: s.name, col: s.col, performers: s.performers })),
    timeSlots,
  };
}

// Google SheetsのセルカラーはR/G/B各0〜1の小数で返るので、#rrggbb形式に変換する。
// 白(未設定扱いのことが多い)はnullを返し、呼び出し側でパレットにフォールバックさせる。
function sheetsColorToHex(color) {
  if (!color) return null;
  const r = Math.round((color.red || 0) * 255);
  const g = Math.round((color.green || 0) * 255);
  const b = Math.round((color.blue || 0) * 255);
  if (r >= 250 && g >= 250 && b >= 250) return null;
  const toHex = (n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

// スプレッドシートのステージ名セル(見出し行)の背景色を、Google Sheets APIで取得する。
// CSVエクスポートには書式(色)情報が含まれないため、こちらは別APIを使う。
// APIキー未設定・取得失敗時は空オブジェクトを返し、呼び出し側でパレットにフォールバックさせる。
async function fetchStageColorsFromSheetsApi(sheetId, gid, stageCols) {
  const apiKey = process.env.GOOGLE_SHEETS_API_KEY;
  if (!apiKey || !sheetId || stageCols.length === 0) return {};
  try {
    // 1) gid(シートID)から、A1記法で参照するのに必要なシート名を特定する
    const metaResp = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=sheets.properties(sheetId,title)&key=${apiKey}`
    );
    if (!metaResp.ok) return {};
    const meta = await metaResp.json();
    const targetSheet = (meta.sheets || []).find(
      (s) => String(s.properties.sheetId) === String(gid)
    );
    if (!targetSheet) return {};
    const sheetTitle = targetSheet.properties.title;

    // 2) 見出し行(2行目)のセル背景色だけを取得する
    const encodedRange = encodeURIComponent(`${sheetTitle}!2:2`);
    const dataResp = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?ranges=${encodedRange}&fields=sheets.data.rowData.values.userEnteredFormat.backgroundColor&key=${apiKey}`
    );
    if (!dataResp.ok) return {};
    const data = await dataResp.json();
    const rowValues = data.sheets && data.sheets[0] && data.sheets[0].data && data.sheets[0].data[0]
      ? data.sheets[0].data[0].rowData && data.sheets[0].data[0].rowData[0]
        ? data.sheets[0].data[0].rowData[0].values
        : null
      : null;
    if (!rowValues) return {};

    const colorsByCol = {};
    for (const col of stageCols) {
      const cell = rowValues[col];
      const hex = cell ? sheetsColorToHex(cell.userEnteredFormat && cell.userEnteredFormat.backgroundColor) : null;
      if (hex) colorsByCol[col] = hex;
    }
    return colorsByCol;
  } catch (e) {
    return {};
  }
}

// 入力されたURLがGoogleスプレッドシート(https://docs.google.com/spreadsheets/...)かを検証し、
// 正しければURLオブジェクトを、そうでなければnullを返す。
// "docs.google.com/..." のように https:// を省いて貼られた場合は補って解釈する。
function parseGoogleSheetsUrl(input) {
  let text = String(input || "").trim();
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let parsed;
  try {
    parsed = new URL(text);
  } catch (e) {
    return null;
  }
  if (parsed.protocol === "http:") parsed.protocol = "https:";
  if (parsed.protocol !== "https:") return null;
  if (parsed.hostname !== "docs.google.com") return null;
  if (parsed.username || parsed.password || parsed.port) return null;
  if (!parsed.pathname.startsWith("/spreadsheets/")) return null;
  return parsed;
}

// タイムテーブル(ステージごとの出演者+時間帯)をDBと照合し、画面に返す形にまとめる。
// スプレッドシート取り込み・画像読み取りの両方で共通に使う。
// stages: [{ name, performers: [{ name, timeRange: "10:00-10:20" }] }]
// sortByTime=true の時は、ステージをまたいで開始時刻順に並べる(画像読み取り時。一覧表示でも時間順になる)
async function matchTimetableAgainstDb(env, { eventTitle, stages, timeSlots, stageColors, sortByTime = false }) {
  // 全ステージの出演者をまとめてDB照合(ステージをまたいだ重複は稀な前提)
  const groups = await getGroups(false, env);
  const allTokens = [];
  const tokenStageMap = []; // allTokensと同じ並びで、どのステージ名に属するかを記録
  const tokenTimeMap = []; // allTokensと同じ並びで、時間帯("10:00-10:25")を記録
  const entries = [];
  stages.forEach((stage, stageIdx) => {
    for (const performer of stage.performers) {
      entries.push({ stageName: stage.name, stageIdx, name: performer.name, timeRange: performer.timeRange });
    }
  });
  if (sortByTime) {
    const startOf = (tr) => {
      const m = String(tr || "").match(/^(\d{1,2}):(\d{2})/);
      return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : Infinity;
    };
    entries.sort((a, b) => (startOf(a.timeRange) - startOf(b.timeRange)) || (a.stageIdx - b.stageIdx));
  }
  for (const e of entries) {
    allTokens.push(e.name);
    tokenStageMap.push(e.stageName);
    tokenTimeMap.push(e.timeRange);
  }

  const { matched, notFound } = matchListAgainstGroups(allTokens, groups, { dedupe: false });

  // 照合結果とステージ・時間帯の対応付けは、名前ではなく元のトークンの並び順(pagePos)を
  // キーにして行う。同じ出演者が複数のステージ・時間帯に出演する(掛け持ち)場合、
  // 名前をキーにすると2回目以降が1回目を上書きしてしまうため。
  // 表示名(グループ名)はDBの登録名のまま変更しない。
  const stageAssignment = {};
  const performerTimes = {};
  for (const g of matched) {
    const stageName = tokenStageMap[g.pagePos];
    if (stageName) stageAssignment[g.pagePos] = stageName;
    if (tokenTimeMap[g.pagePos]) performerTimes[g.pagePos] = tokenTimeMap[g.pagePos];
  }
  for (const n of notFound) {
    const stageName = tokenStageMap[n.pagePos];
    if (stageName) stageAssignment[n.pagePos] = stageName;
    if (tokenTimeMap[n.pagePos]) performerTimes[n.pagePos] = tokenTimeMap[n.pagePos];
  }

  return {
    eventTitle,
    stages: stages.map((s) => s.name),
    stageColors,
    stageAssignment,
    performerTimes,
    timeSlots,
    matchedCount: matched.length,
    groups: matched,
    notFound,
    dbTotal: groups.length,
  };
}

post("/api/timetable-import", async (req, res, env) => {
  try {
    const { url } = req.body || {};
    if (!url || !url.trim()) {
      return res.status(400).json({ ok: false, error: "スプレッドシートのURLを入力してください" });
    }

    // 通常の共有URL(/spreadsheets/d/{id}/...)と、
    // 「ウェブに公開」で発行されるURL(/spreadsheets/d/e/{publishedId}/pub...)の両方に対応。
    // 後者を使えば、共有リンクは「編集者」のまま他社と共有しつつ、
    // アプリの読み込み専用には別の安定した公開URLを使う、という両立ができる。
    // 取得先はGoogleスプレッドシート(docs.google.com)に限定する。
    // ここを検証しないと、"/spreadsheets/d/e/" を含むだけの無関係なURLを
    // このサーバーに取得させる踏み台(SSRF)として悪用できてしまう。
    const sheetUrl = parseGoogleSheetsUrl(url);
    if (!sheetUrl) {
      return res.status(400).json({ ok: false, error: "GoogleスプレッドシートのURLではないようです" });
    }

    const publishedMatch = url.match(/\/spreadsheets\/d\/e\/([a-zA-Z0-9_-]+)/);
    const gidMatch = url.match(/[#&?]gid=(\d+)/);
    const gid = gidMatch ? gidMatch[1] : "0";
    let sheetId = null; // Sheets API(色取得)は「ウェブに公開」URLでは使えないため、通常URLの時だけ設定する

    let csvUrl;
    if (publishedMatch) {
      if (/output=csv/i.test(url)) {
        // すでにCSV出力形式で公開されたURL(gid指定なしのことが多い)は、そのまま使う。
        // gidを勝手に付け足すと、意図した公開タブと違うシートを指してしまう恐れがあるため。
        csvUrl = sheetUrl.href; // 検証済みのURL(https://docs.google.com/...)を使う
      } else if (gidMatch) {
        csvUrl = `https://docs.google.com/spreadsheets/d/e/${publishedMatch[1]}/pub?gid=${gid}&single=true&output=csv`;
      } else {
        csvUrl = `https://docs.google.com/spreadsheets/d/e/${publishedMatch[1]}/pub?output=csv`;
      }
    } else {
      const idMatch = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
      if (!idMatch) {
        return res.status(400).json({ ok: false, error: "GoogleスプレッドシートのURLではないようです" });
      }
      sheetId = idMatch[1];
      csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`;
    }

    const csvResp = await fetch(csvUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      },
    });
    if (!csvResp.ok) {
      return res.status(400).json({
        ok: false,
        error: `スプレッドシートを取得できませんでした(HTTP ${csvResp.status})。共有設定が「リンクを知っている全員が閲覧可」になっているか、URLに正しいシートのgidが含まれているかを確認してください。共有リンクを「編集者」にしている場合は、代わりに「ファイル→共有→ウェブに公開」で発行したURLもお試しください。`,
      });
    }
    const csvText = await csvResp.text();
    const rows = parseCsv(csvText);
    const { eventTitle, stages, timeSlots } = parseTimetableCsv(rows);

    if (stages.length === 0) {
      return res.status(400).json({
        ok: false,
        error: "ステージ情報を読み取れませんでした。シートの形式(1行目タイトル、2行目にステージ名の見出し)を確認してください。",
      });
    }

    // ステージ名セル(見出し行)の色をGoogle Sheets APIから取得できれば使う。
    // 取得できなければ空のまま(呼び出し側=クライアントが自動パレットにフォールバックする)
    const colorsByCol = await fetchStageColorsFromSheetsApi(
      sheetId,
      gid,
      stages.map((s) => s.col)
    );
    const stageColors = {};
    for (const s of stages) {
      if (colorsByCol[s.col]) stageColors[s.name] = colorsByCol[s.col];
    }

    const result = await matchTimetableAgainstDb(env, { eventTitle, stages, timeSlots, stageColors });
    res.json({ ok: true, ...result });
  } catch (e) {
    fail(res, e, "タイムテーブルの取り込みに失敗しました。時間をおいて再度お試しください。");
  }
});


// ---- タイムテーブル画像の読み取り(Gemini API) ----
// 告知画像などのタイムテーブルをGeminiに読ませ、ステージ・出演時間・グループ名を取り出す。
// 取り出した内容はスプレッドシート取り込みと同じ形にして、同じ照合処理(matchTimetableAgainstDb)に流す。
// APIキーは `npx wrangler secret put GEMINI_API_KEY` で登録する(ローカル開発時は .dev.vars)。
// モデルは GEMINI_MODEL で上書きでき、未指定なら下の候補を順に試す(提供終了などで404の時だけ次へ)。
const GEMINI_MODEL_CANDIDATES = ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-2.5-flash"];
const TIMETABLE_IMAGE_MAX_BASE64 = 8 * 1024 * 1024; // 約6MBの画像まで(画面側で縮小してから送る)
const TIMETABLE_IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"];

const TIMETABLE_IMAGE_PROMPT = `この画像はアイドルのライブイベントのタイムテーブルです。
ライブ出演枠だけを読み取り、指定のJSON形式で返してください。

ルール:
- eventTitle: 画像内のイベント名(日付やDAY表記があれば含める)。分からなければ空文字。
- stages: ステージ(会場・フロア・ステージ名)ごとに分ける。ステージが1つだけ、または名前が書かれていない場合は name を "メイン" にする。
- stages[].color: そのステージの見出しやブロックの代表色を "#rrggbb" で。白や判断できない場合は空文字。
- performers: そのステージのライブ出演枠を時間順に。
  - start / end: "HH:MM" の24時間表記。深夜0時を過ぎる場合は "24:30" のように24以上で続ける。終了時刻が書かれていなければ end は空文字。
  - name: グループ名・出演者名を画像の表記どおりに(読み仮名や補足の括弧書きは除く)。複数組の合同枠は表記どおり1つの名前にする。
- 次のものは出演枠に含めない: 特典会・物販・チェキ会の枠、転換・休憩、OPEN/START/開場/開演、Coming soon/TBA/調整中などの未発表枠、注意書き。
- 画像に無いものを推測で補わない。読み取れない文字があっても、読めた範囲で返す。`;

const TIMETABLE_IMAGE_SCHEMA = {
  type: "OBJECT",
  properties: {
    eventTitle: { type: "STRING" },
    stages: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING" },
          color: { type: "STRING" },
          performers: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                start: { type: "STRING" },
                end: { type: "STRING" },
                name: { type: "STRING" },
              },
              required: ["start", "end", "name"],
            },
          },
        },
        required: ["name", "color", "performers"],
      },
    },
  },
  required: ["eventTitle", "stages"],
};

async function geminiExtractTimetable(base64, mimeType) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new PublicError("画像読み取りの設定がまだです(GEMINI_API_KEY が未登録です)");
  }
  const models = process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL] : GEMINI_MODEL_CANDIDATES;
  const body = JSON.stringify({
    contents: [
      {
        role: "user",
        parts: [
          { inline_data: { mime_type: mimeType, data: base64 } },
          { text: TIMETABLE_IMAGE_PROMPT },
        ],
      },
    ],
    generation_config: {
      response_mime_type: "application/json",
      response_schema: TIMETABLE_IMAGE_SCHEMA,
      temperature: 0,
    },
  });

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body,
      }
    );
    if (resp.status === 404 && i < models.length - 1) {
      console.warn(`Geminiモデル ${model} が見つからないため次の候補を試します`);
      continue;
    }
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      console.error(`Gemini API エラー (HTTP ${resp.status}, model ${model}): ${errText}`);
      if (resp.status === 429) {
        throw new PublicError("画像読み取りの利用上限(無料枠)に達しました。しばらく時間をおいてお試しください。");
      }
      if (resp.status === 400 || resp.status === 403) {
        throw new PublicError(`画像読み取りでエラーが発生しました(HTTP ${resp.status})。APIキーの設定をご確認ください。`);
      }
      throw new PublicError(`画像読み取りでエラーが発生しました(HTTP ${resp.status})`);
    }
    const data = await resp.json();
    const text = (((data.candidates || [])[0] || {}).content || {}).parts
      ? data.candidates[0].content.parts.map((p) => p.text || "").join("")
      : "";
    if (!text) {
      console.error("Gemini 応答が空です:", JSON.stringify(data).slice(0, 2000));
      throw new PublicError("画像からタイムテーブルを読み取れませんでした。");
    }
    try {
      return JSON.parse(text);
    } catch (e) {
      console.error("Gemini 応答がJSONではありません:", text.slice(0, 2000));
      throw new PublicError("画像からタイムテーブルを読み取れませんでした。");
    }
  }
  throw new PublicError("画像読み取りに使えるモデルが見つかりませんでした。");
}

function parseClock(t) {
  const m = String(t || "").trim().replace(/[：]/g, ":").match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (h > 30 || min > 59) return null;
  return h * 60 + min;
}

function formatClock(minutes) {
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
}

const NON_PERFORMANCE_PATTERN =
  /^(転換|休憩|open|start|開場|開演|終演|特典会|物販|チェキ|comm?ing\s*soon|tba|調整中|未定|\?+|？+)$/i;

// Geminiの読み取り結果(または履歴に保存した読み取り結果)を検証・整形し、
// スプレッドシート取り込みと同じ { eventTitle, stages, timeSlots, stageColors } の形にする。
// 時間目盛り(timeSlots)は、全出演枠の開始〜終了を5分刻みで埋め、半端な時刻(12:12等)も含める。
function normalizeExtractedTimetable(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const eventTitle = String(src.eventTitle || "").trim().slice(0, 200);
  const stageList = Array.isArray(src.stages) ? src.stages.slice(0, 30) : [];

  const byName = new Map(); // 同じステージ名が分かれて返ってきた場合は1つにまとめる
  const stages = [];
  const stageColors = {};
  const extracted = { eventTitle, stages: [] }; // 履歴に保存する整形済みの読み取り結果
  for (let i = 0; i < stageList.length; i++) {
    const st = stageList[i] || {};
    const name = String(st.name || "").trim().slice(0, 60) || `ステージ${i + 1}`;
    const items = byName.has(name) ? byName.get(name).items : [];
    for (const p of (Array.isArray(st.performers) ? st.performers.slice(0, 200) : [])) {
      const perfName = String((p && p.name) || "").trim().slice(0, 100);
      const start = parseClock(p && p.start);
      if (!perfName || start === null) continue;
      if (NON_PERFORMANCE_PATTERN.test(perfName.replace(/\s+/g, " "))) continue;
      let end = parseClock(p && p.end);
      if (end !== null && end <= start) end = null;
      items.push({ name: perfName, start, end });
    }
    if (byName.has(name)) continue; // 既存ステージに追加済み(並べ替え・整形は最初の登場時の処理でまとめて行う)
    byName.set(name, { items, color: String(st.color || "").trim() });
  }

  for (const [name, { items, color }] of byName) {
    items.sort((a, b) => a.start - b.start);
    // 終了時刻が無い枠は、同じステージの次の枠の開始まで(最後の枠は20分)とみなす
    for (let k = 0; k < items.length; k++) {
      if (items[k].end === null) {
        const next = items.slice(k + 1).find((it) => it.start > items[k].start);
        items[k].end = next ? next.start : items[k].start + 20;
      }
    }
    if (items.length === 0) continue;

    if (/^#[0-9a-f]{6}$/i.test(color) && !/^#f[a-f0-9]f[a-f0-9]f[a-f0-9]$/i.test(color)) {
      stageColors[name] = color.toLowerCase();
    }
    stages.push({
      name,
      performers: items.map((it) => ({ name: it.name, timeRange: `${formatClock(it.start)}-${formatClock(it.end)}` })),
    });
    extracted.stages.push({
      name,
      color: stageColors[name] || "",
      performers: items.map((it) => ({ start: formatClock(it.start), end: formatClock(it.end), name: it.name })),
    });
  }

  const marks = new Set();
  let minStart = Infinity;
  let maxEnd = -Infinity;
  for (const st of extracted.stages) {
    for (const p of st.performers) {
      const a = parseClock(p.start);
      const b = parseClock(p.end);
      marks.add(a);
      marks.add(b);
      minStart = Math.min(minStart, a);
      maxEnd = Math.max(maxEnd, b);
    }
  }
  if (Number.isFinite(minStart)) {
    for (let t = Math.floor(minStart / 5) * 5; t <= maxEnd; t += 5) marks.add(t);
  }
  const timeSlots = [...marks].sort((a, b) => a - b).map(formatClock);

  return { eventTitle, stages, timeSlots, stageColors, extracted };
}

async function hashExtracted(extracted) {
  const enc = new TextEncoder().encode(JSON.stringify(extracted));
  const digest = await crypto.subtle.digest("SHA-256", enc);
  return Array.from(new Uint8Array(digest).slice(0, 8))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function respondWithExtracted(res, env, raw) {
  const normalized = normalizeExtractedTimetable(raw);
  if (normalized.stages.length === 0) {
    return res.status(400).json({
      ok: false,
      error: "画像からライブの出演枠を読み取れませんでした。タイムテーブル全体が写った、文字がはっきり読める画像でお試しください。",
    });
  }
  const result = await matchTimetableAgainstDb(env, { ...normalized, sortByTime: true });
  // 履歴・当日レギュ変更・端末キャッシュの識別に使うキー(読み取り内容が同じなら同じキーになる)
  const sourceKey = `image:${await hashExtracted(normalized.extracted)}`;
  res.json({ ok: true, ...result, extracted: normalized.extracted, sourceKey });
}

// 画像を受け取り、Geminiで読み取ってからDBと照合する
post("/api/timetable-image", async (req, res, env) => {
  try {
    const { image, mimeType } = req.body || {};
    if (typeof image !== "string" || !image) {
      return res.status(400).json({ ok: false, error: "画像が送られていません" });
    }
    if (!TIMETABLE_IMAGE_MIME_TYPES.includes(mimeType)) {
      return res.status(400).json({ ok: false, error: "JPEG・PNG・WebPの画像を選んでください" });
    }
    if (image.length > TIMETABLE_IMAGE_MAX_BASE64 || !/^[A-Za-z0-9+/]+=*$/.test(image)) {
      return res.status(400).json({ ok: false, error: "画像が大きすぎるか、形式が正しくありません" });
    }
    const raw = await geminiExtractTimetable(image, mimeType);
    await respondWithExtracted(res, env, raw);
  } catch (e) {
    fail(res, e, "画像の読み取りに失敗しました。時間をおいて再度お試しください。");
  }
});

// 履歴から呼び出した時用: 保存済みの読み取り結果で、DB照合だけをやり直す(Geminiは呼ばない)
post("/api/timetable-extracted", async (req, res, env) => {
  try {
    const { extracted } = req.body || {};
    if (!extracted || typeof extracted !== "object") {
      return res.status(400).json({ ok: false, error: "読み取り結果がありません" });
    }
    await respondWithExtracted(res, env, extracted);
  } catch (e) {
    fail(res, e, "タイムテーブルの照合に失敗しました。時間をおいて再度お試しください。");
  }
});


export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const route = routes.find((r) => r.method === request.method && r.path === url.pathname);

    if (!route) {
      // "/api/*" 以外はwrangler.jsoncのrun_worker_first設定により
      // 本来ここに来ないが、念のためAssetsへフォールバックする
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return new Response("Not Found", { status: 404 });
    }

    let body = {};
    if (request.method === "POST") {
      try {
        body = await request.json();
      } catch (e) {
        body = {};
      }
    }
    const req = {
      body,
      headers: Object.fromEntries(request.headers),
      method: request.method,
      query: Object.fromEntries(url.searchParams),
    };
    const { res, promise } = createRes();
    route.handler(req, res, env);
    return promise;
  },
};