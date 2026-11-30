/**
 * 天翼云盘自动签到 + 抽奖
 *
 * 两条通道：
 * 1) 网页 Cookie（TYYP_COOKIE）：签到 + 每日 3 次抽奖（每次 50M）
 *    —— 抽奖接口只认网页登录态，必须走这条
 * 2) 刷新令牌（TYYP_REFRESH_TOKEN）：Cookie 失效时的保底签到 + 容量查询
 *
 * Cookie 有效期约 1~3 个月，过期后抽奖自动跳过，签到仍由令牌通道完成。
 */
const fs = require("fs");
const path = require("path");
const { CloudClient, FileTokenStore } = require("cloud189-sdk");

const TOKEN_PATH = path.join(__dirname, "token.json");
const TY_COOKIE = (process.env.TYYP_COOKIE || "").trim();

/**
 * 取网页 Cookie：优先 TYYP_COOKIE；
 * 兜底从 TYYP_REFRESH_TOKEN 的 JSON 里读 cookie 字段（令牌与 Cookie 同一个 Secret，便于只维护一处）
 */
function readCookie() {
  if (TY_COOKIE) return TY_COOKIE;
  const raw = (process.env.TYYP_REFRESH_TOKEN || "").trim();
  if (!raw || raw[0] !== "{") return "";
  try {
    return String(JSON.parse(raw).cookie || "").trim();
  } catch (_) {
    return "";
  }
}

const UA_MOBILE =
  "Mozilla/5.0 (Linux; Android 11; KB2000 Build/RP1A.201005.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/74.0.3729.136 Mobile Safari/537.36 Ecloud/9.0.6 Android/30 clientId/538135150693412 clientModel/KB2000 clientChannelId/qq proVersion/1.0.6";
const SIGN_REFERER = "https://m.cloud.189.cn/zhuanti/2016/sign/index.jsp?albumBackupOpened=1";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function seedTokenIfMissing() {
  if (fs.existsSync(TOKEN_PATH)) {
    try {
      const t = JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8"));
      if (t.refreshToken) return true; // 已有有效令牌（可能来自 cache）
    } catch (_) {
      /* 文件损坏，重新播种 */
    }
  }
  const raw = (process.env.TYYP_REFRESH_TOKEN || "").trim();
  if (!raw) return false;
  let tokenObj;
  try {
    tokenObj = JSON.parse(raw);
  } catch (_) {
    tokenObj = { accessToken: "", refreshToken: raw };
  }
  if (!tokenObj.refreshToken) return false;
  // 只落盘令牌字段，Cookie 不写进 token.json（避免随 cache 落盘）
  const persist = {
    accessToken: tokenObj.accessToken || "",
    refreshToken: tokenObj.refreshToken,
    expiresIn: tokenObj.expiresIn || 0,
  };
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(persist));
  console.log("已从 Secret 播种令牌。");
  return true;
}

async function webGet(url, cookie, host) {
  const headers = {
    "User-Agent": UA_MOBILE,
    Accept: "application/json;charset=UTF-8",
    Cookie: cookie,
    Referer: SIGN_REFERER,
  };
  if (host) headers.Host = host;
  const res = await fetch(url, { headers, redirect: "follow" });
  return { status: res.status, text: await res.text() };
}

/** Cookie 通道：签到 + 3 次抽奖。Cookie 失效返回 false */
async function cookieCheckin(cookie) {
  // 1) 签到
  const signUrl = `https://cloud.189.cn/mkt/userSign.action?rand=${Date.now()}&clientType=TELEANDROID&version=9.0.6&model=KB2000`;
  const signRes = await webGet(signUrl, cookie, "cloud.189.cn");
  let sign = null;
  try {
    sign = JSON.parse(signRes.text);
  } catch (_) {
    console.log(`[Cookie] 签到接口返回非 JSON（Cookie 可能已失效）：${signRes.text.slice(0, 120)}`);
    return false;
  }
  if (sign.errorCode || typeof sign.netdiskBonus === "undefined") {
    console.log(`[Cookie] 签到失败：${sign.errorCode || "未知"} ${sign.errorMsg || ""}`);
    return false;
  }
  console.log(`[Cookie] ${sign.isSign ? "今日已签到" : "签到成功"}，获得 ${sign.netdiskBonus}M`);

  // 2) 抽奖（3 个任务各一次，每次 50M 空间）
  const tasks = [
    ["TASK_SIGNIN", "签到抽奖"],
    ["TASK_SIGNIN_PHOTOS", "拍照抽奖"],
    ["TASK_2022_FLDFS_KJ", "备份抽奖"],
  ];
  let total = 0;
  for (let i = 0; i < tasks.length; i++) {
    if (i > 0) await sleep(5000); // 间隔 5 秒，避免风控
    const [taskId, label] = tasks[i];
    const url = `https://m.cloud.189.cn/v2/drawPrizeMarketDetails.action?taskId=${taskId}&activityId=ACT_SIGNIN`;
    try {
      const r = await webGet(url, cookie, "m.cloud.189.cn");
      let b = null;
      try {
        b = JSON.parse(r.text);
      } catch (_) {}
      if (!b) {
        console.log(`[抽奖] ${label}：返回异常 ${r.text.slice(0, 100)}`);
      } else if (b.errorCode === "User_Not_Chance") {
        console.log(`[抽奖] ${label}：次数不足（今日已抽完）`);
      } else if (b.errorCode) {
        console.log(`[抽奖] ${label}：失败 ${b.errorCode} ${b.errorMsg || ""}`);
      } else {
        const prize = b.prizeName || "未知奖品";
        console.log(`[抽奖] ${label}：获得 ${prize}`);
        const m = String(prize).match(/(\d+)\s*M/i);
        if (m) total += Number(m[1]);
      }
    } catch (e) {
      console.log(`[抽奖] ${label}：请求异常 ${e.message}`);
    }
  }
  console.log(`[抽奖] 本次抽奖合计约 ${total}M 空间`);
  return true;
}

const fmt = (v) => (typeof v === "number" && !isNaN(v) ? (v / 1024 / 1024 / 1024).toFixed(2) + " GB" : "未知");

async function main() {
  let cookieOk = false;
  const cookie = readCookie();

  // 通道一：网页 Cookie（签到 + 抽奖）
  if (cookie) {
    try {
      cookieOk = await cookieCheckin(cookie);
    } catch (e) {
      console.log(`[Cookie] 通道异常：${e.message}`);
    }
  } else {
    console.log("未配置 Cookie，跳过抽奖环节。");
  }

  // 通道二：令牌（容量查询 + Cookie 失效时的保底签到）
  const hasToken = seedTokenIfMissing();
  if (!hasToken) {
    if (cookieOk) {
      console.log("未配置令牌，容量信息与保底签到跳过。");
    } else {
      console.error("错误：既没有可用的 TYYP_COOKIE，也没有 TYYP_REFRESH_TOKEN。");
      process.exit(2);
    }
  } else {
    try {
      const client = new CloudClient({ token: new FileTokenStore(TOKEN_PATH) });
      const info = await client.getUserSizeInfo();
      const ci = info.cloudCapacityInfo || {};
      console.log(
        `登录成功! 账号 ${info.account || "-"}，个人容量 ${fmt(ci.totalSize)}（已用 ${fmt(ci.usedSize)}，剩余 ${fmt(ci.freeSize)}）`
      );

      if (!cookieOk) {
        const sign = await client.userSign();
        console.log(`[令牌] ${sign.isSign ? "今日已签到（本任务每日仅计一次）" : "签到成功!"}，空间奖励 ${sign.netdiskBonus}M`);
      } else {
        console.log("[令牌] 签到已由 Cookie 通道完成，此处仅查询容量。");
      }
    } catch (e) {
      // 令牌通道失败不应拖垮整体（Cookie 通道可能已签到成功）
      console.log(`[令牌] 通道异常：${e.message}${cookieOk ? "（签到已由 Cookie 完成）" : ""}`);
      if (!cookieOk) throw e;
    }
  }

  console.log("所有账户处理完成！");
}

main().catch((e) => {
  console.error("签到失败:", e.response ? `${e.response.statusCode} ${JSON.stringify(e.response.body)}` : e.message);
  process.exit(1);
});
