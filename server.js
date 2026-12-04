const express = require('express');
const cors = require('cors');
const si = require('systeminformation');
const Docker = require('dockerode');
const wol = require('wake_on_lan');
const ping = require('ping');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const { exec, execSync } = require('child_process');
const crypto = require('crypto');

require('dotenv').config({ path: path.join(__dirname, '.env') });

const app = express();
const PORT = 3000;
// 自動偵測 Windows 或 Linux/DSM
const isWin = process.platform === 'win32';
const docker = new Docker(
  isWin
    ? { socketPath: '//./pipe/docker_engine' } // Windows Docker Desktop 通訊路徑
    : { socketPath: '/var/run/docker.sock' }   // Linux / 群暉 DSM 通訊路徑
);

const SUPER_ADMIN = process.env.SUPER_ADMIN_EMAIL?.trim().toLowerCase();
if (!SUPER_ADMIN) throw new Error('請設定 SUPER_ADMIN_EMAIL');

// Cloudflare Zero Trust 設定
const CF_CONFIG = {
  API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
  ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
  GROUP_ID: process.env.CLOUDFLARE_GROUP_ID
};

// Home Assistant 連線設定
const HA_CONFIG = {
  BASE_URL: process.env.HA_URL,
  TOKEN: process.env.HA_TOKEN
};

// 資料檔與 SSH 金鑰路徑
const DATA_DIR = path.join(__dirname, 'data');
const SSH_DIR = path.join(DATA_DIR, 'ssh');
const PRIVATE_KEY_PATH = path.join(SSH_DIR, 'id_ed25519');
const PUBLIC_KEY_PATH = path.join(SSH_DIR, 'id_ed25519.pub');

const BOOKMARKS_FILE = path.join(DATA_DIR, 'bookmarks.json');
const WOL_FILE = path.join(DATA_DIR, 'wol_devices.json');
const PERM_FILE = path.join(DATA_DIR, 'permissions.json');
const TV_FILE = path.join(DATA_DIR, 'tv_devices.json'); 

const axios = require('axios');
const { wrapper } = require('axios-cookiejar-support');
const { CookieJar } = require('tough-cookie');
const { DdddOcr, MODEL_TYPE } = require('ddddocr-node');
const os = require('os');
const sharp = require('sharp');

// 共用 OCR 實例，避免每次查詢重新載入模型。
const ocrStandard = new DdddOcr();
ocrStandard.setRanges(0); // 0 = 僅限純數字 0-9

const ocrBeta = new DdddOcr();
ocrBeta.setOcrMode(MODEL_TYPE.OCR_BETA); // Beta 模型對干擾線抗性更強
ocrBeta.setRanges(0);

const HOUSING_CONFIG = {
  USERNAME: process.env.HOUSING_USER,
  PASSWORD: process.env.HOUSING_PASSWORD,
  LABEL: process.env.HOUSING_LABEL || '',
  ROOM: process.env.HOUSING_ROOM || '',
  CUSTOMER_ID: process.env.HOUSING_CUSTOMER_ID || '',
  APPLICATION_ID: process.env.HOUSING_APPLICATION_ID || '',
  DELIVERY_PATH: process.env.HOUSING_DELIVERY_PATH || '',
  FALLBACK_BANK_ACCOUNT: process.env.HOUSING_FALLBACK_BANK_ACCOUNT || '',
  FALLBACK_AMOUNT: process.env.HOUSING_FALLBACK_AMOUNT || '',
  FALLBACK_PERIOD: process.env.HOUSING_FALLBACK_PERIOD || '',
  FALLBACK_DEADLINE: process.env.HOUSING_FALLBACK_DEADLINE || '',
  FALLBACK_TOTAL: process.env.HOUSING_FALLBACK_TOTAL || '',
  FALLBACK_CURRENT_AMOUNT: process.env.HOUSING_FALLBACK_CURRENT_AMOUNT || '',
  FALLBACK_PERIOD_START: process.env.HOUSING_FALLBACK_PERIOD_START || '',
  FALLBACK_PERIOD_END: process.env.HOUSING_FALLBACK_PERIOD_END || '',
  API_BASE: 'https://socialhousing.taichung.gov.tw/mgtsvc'
};

// 全域快取：記住登入成功的 Session 與 Token，避免每次按按鈕都要重新辨識驗證碼！
let cachedHousingClient = null;
let cachedAuthToken = null;

const pdfParse = require('pdf-parse');

// HTTP 中介層與靜態頁面
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(SSH_DIR)) fs.mkdirSync(SSH_DIR, { recursive: true });

// 首次啟動時建立 SSH 金鑰，後續沿用既有檔案。
const ensureSshKeys = () => {
  if (fs.existsSync(PRIVATE_KEY_PATH) && fs.existsSync(PUBLIC_KEY_PATH)) {
    return { success: true };
  }

  try {
    console.log('[SSH Key] 正在透過 Node.js 生成 ed25519 金鑰對...');
    
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'der' }
    });

    // OpenSSH 公鑰需要附上類型與長度欄位。
    const rawPubKey = publicKey.subarray(-32);
    
    const typeBuf = Buffer.from('ssh-ed25519');
    const typeLen = Buffer.alloc(4);
    typeLen.writeUInt32BE(typeBuf.length, 0);
    
    const keyLen = Buffer.alloc(4);
    keyLen.writeUInt32BE(rawPubKey.length, 0);

    const openSshBlob = Buffer.concat([typeLen, typeBuf, keyLen, rawPubKey]);
    const openSshPubKey = `ssh-ed25519 ${openSshBlob.toString('base64')} portal-ssh-key`;

    fs.writeFileSync(PRIVATE_KEY_PATH, privateKey, { mode: 0o600 });
    fs.writeFileSync(PUBLIC_KEY_PATH, openSshPubKey, { mode: 0o644 });

    console.log('[SSH Key] 金鑰對已成功寫入 web/data/ssh/！');
    return { success: true };
  } catch (err) {
    console.error('[SSH Key] 生成金鑰時發生錯誤:', err.message);
    return { success: false, error: err.message };
  }
};

// 初始化缺少的本機資料檔。
ensureSshKeys();

if (!fs.existsSync(TV_FILE)) {
  fs.writeFileSync(TV_FILE, JSON.stringify([], null, 2));
}
if (!fs.existsSync(BOOKMARKS_FILE)) {
  fs.writeFileSync(BOOKMARKS_FILE, JSON.stringify([
    { id: 1, name: 'Portainer', url: process.env.DEFAULT_PORTAINER_URL, group: '系統' },
    { id: 2, name: 'DSM 桌面', url: process.env.DEFAULT_DSM_URL, group: '系統' }
  ].filter(bookmark => bookmark.url), null, 2));
}
if (!fs.existsSync(WOL_FILE)) {
  fs.writeFileSync(WOL_FILE, JSON.stringify([
    { id: 1, name: '工作主機', mac: process.env.DEFAULT_WOL_MAC, ip: process.env.DEFAULT_WOL_IP }
  ].filter(device => device.mac && device.ip), null, 2));
}

// 內建權限與本機帳號資料
const getSuperAdminPerm = (nickname = process.env.SUPER_ADMIN_NICKNAME) => ({
  email: SUPER_ADMIN,
  nickname: nickname || '超級管理員',
  isSuperAdmin: true,
  tabs: ['home', 'social_housing', 'dyson_fan', 'tv_remote', 'docker_log', 'admin_perm', 'logout'],
  permissions: {
    disk: { read: true, write: true },
    sys_load: { read: true, write: true },
    net_bandwidth: { read: true, write: true },
    docker_status: { read: true, write: true },
    bookmarks: { read: true, write: true, allowedIds: ['all'] },
    wol: { read: true, write: true, allowedIds: ['all'] },
    ping: { read: true, write: true },
    social_housing: { read: true, write: true },
    dyson_fan: { read: true, write: true },
    tv_remote: { read: true, write: true },
    docker_log: { read: true, write: true },
    admin_perm: { read: true, write: true }
  }
});

const getDefaultUserPerm = (email) => {
  if (email.toLowerCase() === SUPER_ADMIN) return getSuperAdminPerm();
  return {
    email: email.toLowerCase(),
    nickname: '',
    isSuperAdmin: false,
    tabs: ['home', 'logout'],
    permissions: {
      disk: { read: true, write: false },
      sys_load: { read: true, write: false },
      net_bandwidth: { read: true, write: false },
      docker_status: { read: false, write: false },
      bookmarks: { read: false, write: false, allowedIds: [] },
      wol: { read: false, write: false, allowedIds: [] },
      ping: { read: false, write: false },
      dyson_fan: { read: false, write: false },
      docker_log: { read: false, write: false },
      admin_perm: { read: false, write: false }
    }
  };
};

if (!fs.existsSync(PERM_FILE)) {
  const initialData = { users: {} };
  initialData.users[SUPER_ADMIN] = getSuperAdminPerm();
  fs.writeFileSync(PERM_FILE, JSON.stringify(initialData, null, 2));
}

const getPermissionsData = () => {
  const data = JSON.parse(fs.readFileSync(PERM_FILE, 'utf-8'));
  data.users[SUPER_ADMIN] = getSuperAdminPerm(data.users[SUPER_ADMIN]?.nickname);
  return data;
};

const savePermissionsData = (data) => {
  data.users[SUPER_ADMIN] = getSuperAdminPerm(data.users[SUPER_ADMIN]?.nickname);
  fs.writeFileSync(PERM_FILE, JSON.stringify(data, null, 2));
};

// Cloudflare Access 群組讀寫
const fetchCFGroup = async () => {
  const url = `https://api.cloudflare.com/client/v4/accounts/${CF_CONFIG.ACCOUNT_ID}/access/groups/${CF_CONFIG.GROUP_ID}`;
  const res = await fetch(url, {
    headers: { 'Authorization': `Bearer ${CF_CONFIG.API_TOKEN}`, 'Content-Type': 'application/json' }
  });
  const data = await res.json();
  if (!data.success) throw new Error(data.errors?.[0]?.message || '無法存取 Cloudflare 群組');
  return data.result;
};

const updateCFGroupInclude = async (newIncludeList) => {
  const group = await fetchCFGroup();
  const url = `https://api.cloudflare.com/client/v4/accounts/${CF_CONFIG.ACCOUNT_ID}/access/groups/${CF_CONFIG.GROUP_ID}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Authorization': `Bearer ${CF_CONFIG.API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: group.name, include: newIncludeList, require: group.require || [], exclude: group.exclude || [] })
  });
  const data = await res.json();
  if (!data.success) throw new Error(data.errors?.[0]?.message || '更新 Cloudflare 群組失敗');
  return data.result;
};

// 缺少 Access 身分標頭時，沿用本機的身分設定。
const getRequestEmail = (req) => {
  const cfEmail = req.headers['cf-access-authenticated-user-email'];
  if (cfEmail) return cfEmail.toLowerCase().trim();
  return (process.env.DEV_EMAIL || SUPER_ADMIN).toLowerCase().trim();
};
// 社宅帳期以台灣時間計算，上游資料可能使用西元或民國格式。
function getCurrentTaiwanYm() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit'
  }).formatToParts(new Date());

  const year = parseInt(parts.find(p => p.type === 'year').value, 10);
  const month = parts.find(p => p.type === 'month').value; // '01' ~ '12'
  const rocYear = year - 1911;

  return {
    adYm: `${year}-${month}`,
    rocYm: `${rocYear}/${month}`,
    rocYmNoPad: `${rocYear}/${parseInt(month, 10)}`
  };
}

function pickCurrentMonthBill(rawData) {
  if (!Array.isArray(rawData) || rawData.length === 0) return null;
  const { adYm, rocYm, rocYmNoPad } = getCurrentTaiwanYm();

  // 用帳期欄位或起始日比對本月帳單。
  const currentMonthBill = rawData.find(item => {
    const itemRocYm = String(item.DT_ROC_YM || '').trim();
    const itemDtB = String(item.DT_B || '').trim();
    return (
      itemRocYm === rocYm ||
      itemRocYm === rocYmNoPad ||
      itemDtB.startsWith(adYm)
    );
  });

  if (currentMonthBill) return currentMonthBill;

  // 本月尚未出帳時，取最近一期且排除未來帳期。
  const notFutureBill = rawData.find(item => {
    const itemDtB = String(item.DT_B || '').slice(0, 7); // 'YYYY-MM'
    return itemDtB && itemDtB <= adYm;
  });

  return notFutureBill || rawData[0];
}

function cleanCaptchaBuffer(buffer) {
  return buffer;
}

// 原圖辨識失敗時才使用影像前處理。
async function preprocessCaptchaLight(imageBuffer) {
  try {
    return await sharp(imageBuffer)
      .extractChannel('green')
      .linear(1.6, -20)
      .toFormat('png')
      .toBuffer();
  } catch (err) {
    return imageBuffer;
  }
}

// 社宅驗證碼辨識
async function recognizeCaptchaRobust(imageBuffer) {
  const uid = crypto.randomUUID();
  const tmpRawPath = path.join(os.tmpdir(), `captcha_raw_${uid}.png`);
  const tmpCleanPath = path.join(os.tmpdir(), `captcha_clean_${uid}.png`);

  try {
    await fs.promises.writeFile(tmpRawPath, imageBuffer);

    // 策略 1：原圖 + Beta 模型
    const text1 = await ocrBeta.classification(tmpRawPath);
    const code1 = (text1 || '').replace(/[^0-9]/g, '').trim();
    if (code1.length === 5) return code1;

    // 策略 2：原圖 + 標準模型
    const text2 = await ocrStandard.classification(tmpRawPath);
    const code2 = (text2 || '').replace(/[^0-9]/g, '').trim();
    if (code2.length === 5) return code2;

    // 策略 3：綠通道降噪後再次辨識
    const cleanBuffer = await preprocessCaptchaLight(imageBuffer);
    await fs.promises.writeFile(tmpCleanPath, cleanBuffer);

    const text3 = await ocrBeta.classification(tmpCleanPath);
    const code3 = (text3 || '').replace(/[^0-9]/g, '').trim();
    if (code3.length === 5) return code3;

    const text4 = await ocrStandard.classification(tmpCleanPath);
    const code4 = (text4 || '').replace(/[^0-9]/g, '').trim();
    if (code4.length === 5) return code4;

    return code1 || code2 || '';
  } catch (err) {
    console.warn('[ddddocr 辨識例外]:', err.message);
    return '';
  } finally {
    // 清除暫存檔
    fs.promises.unlink(tmpRawPath).catch(() => {});
    fs.promises.unlink(tmpCleanPath).catch(() => {});
  }
}

// 取得或更新社宅工作階段。
async function getHousingSession(forceRefresh = false) {
  if (!forceRefresh && cachedHousingClient && cachedAuthToken) {
    return cachedHousingClient;
  }

  let loginSuccess = false;
  let attempts = 0;
  const maxAttempts = 10;
  let client = null;

  while (!loginSuccess && attempts < maxAttempts) {
    attempts++;
    console.log(`[社宅登入] 正在進行第 ${attempts}/${maxAttempts} 次登入流程...`);

    // 每次登入嘗試各自保管 Cookie。
    const jar = new CookieJar();
    client = wrapper(axios.create({
      jar,
      withCredentials: true,
      timeout: 10000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Origin': 'https://17zu.taichung.gov.tw',
        'Referer': 'https://17zu.taichung.gov.tw/',
        'Accept': 'application/json, text/plain, */*'
      }
    }));

    // 1. 下載最新驗證碼 (加上隨機時間戳防止 HTTP 快取)
    const timestamp = Date.now();
    const captchaUrl = `${HOUSING_CONFIG.API_BASE}/Login/Captcha?date=${encodeURIComponent(new Date().toISOString())}&_t=${timestamp}`;
    
    let captchaRes;
    try {
      captchaRes = await client.get(captchaUrl, { responseType: 'arraybuffer' });
    } catch (netErr) {
      console.warn('[社宅登入] 下載驗證碼失敗，重新嘗試...', netErr.message);
      await new Promise(r => setTimeout(r, 600));
      continue;
    }

    const captchaCode = await recognizeCaptchaRobust(Buffer.from(captchaRes.data));
    console.log(`[社宅登入] 第 ${attempts} 次驗證碼辨識結果: [${captchaCode}] (長度: ${captchaCode.length})`);

    // 如果還是抓不到 5 碼，換全新 Session 重試
    if (captchaCode.length !== 5) {
      console.warn('[社宅登入] 長度不符 5 碼，重置 Session 並換一張新驗證碼...');
      await new Promise(r => setTimeout(r, 400));
      continue;
    }

    const payload = {
      CaptchaCode: captchaCode,
      DeviceName: "pwa_household",
      TimeSpan: new Date().toISOString(),
      UserId: HOUSING_CONFIG.USERNAME,
      UserPwd: HOUSING_CONFIG.PASSWORD
    };

    const loginUrl = `${HOUSING_CONFIG.API_BASE}/api/PWALogin/PWAHouseHoldLogin`;

    try {
      const loginRes = await client.post(loginUrl, payload, {
        headers: { 'Content-Type': 'application/json' }
      });

      if (loginRes.data && loginRes.data.Success === true && loginRes.data.StatusCode === 1) {
        const token = loginRes.data.Data;
        const bearerToken = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
        
        client.defaults.headers.common['Authorization'] = bearerToken;

        cachedHousingClient = client;
        cachedAuthToken = bearerToken;

        loginSuccess = true;
        console.log('[社宅登入] 🎉 登入成功！已鎖定 Token');
        break;
      } else {
        console.warn(`[社宅登入] 驗證碼可能有細微角度誤差 (${loginRes.data?.Message})，重置 Session 重試...`);
      }
    } catch (err) {
      console.warn('[社宅登入] 請求失敗:', err.message);
    }

    // 兩次登入嘗試之間保留短暫間隔。
    await new Promise(r => setTimeout(r, 400 + Math.random() * 300));
  }

  if (!loginSuccess) {
    throw new Error('社宅多次登入重試未成功，請點選重新整理。');
  }

  return cachedHousingClient;
}

// 社宅繳費單解析與下載
async function parseBankInfoFromPdf(client, pdfPayload) {
  try {
    const pdfBuffer = await fetchRealPdfBuffer(client, pdfPayload);
    const pdfData = await pdfParse(pdfBuffer);
    const text = pdfData.text || '';

    // 正則匹配帳號 (14~16 位連續數字，社宅台銀虛擬帳號格式)
    const accMatch = text.match(/(?:轉入帳號|帳號|繳款帳號)[：:\s]*(\d{14,16})/);
    // 匹配銀行代號與名稱
    const bankCodeMatch = text.match(/臺灣銀行.*?\(?(\d{3})\)?/) || text.match(/(?:銀行代號|銀行)[：:\s]*.*?\(?(\d{3})\)?/);
    const amtMatch = text.match(/(?:轉入金額|應繳金額|應繳總額)[：:\s]*(?:NT\$)?\s*([\d,]+)/);

    return {
      bankName: '臺灣銀行',
      bankCode: bankCodeMatch ? bankCodeMatch[1] : '004',
      accountNumber: accMatch ? accMatch[1] : HOUSING_CONFIG.FALLBACK_BANK_ACCOUNT,
      transferAmount: amtMatch ? amtMatch[1] : HOUSING_CONFIG.FALLBACK_AMOUNT
    };
  } catch (err) {
    console.warn('[PDF轉帳資訊解析例外，改用預設標準帳號]:', err.message);
    return {
      bankName: '臺灣銀行',
      bankCode: '004',
      accountNumber: HOUSING_CONFIG.FALLBACK_BANK_ACCOUNT,
      transferAmount: HOUSING_CONFIG.FALLBACK_AMOUNT
    };
  }
}
// 上游可能直接回傳 PDF，或以 JSON 提供下載網址。
async function fetchRealPdfBuffer(client, pdfPayload) {
  const pdfApiUrl = `${HOUSING_CONFIG.API_BASE}/api/PWAPayment/GetPaymentFileUrl`;
  const fileRes = await client.post(pdfApiUrl, pdfPayload, {
    responseType: 'arraybuffer',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/pdf, application/json, */*'
    }
  });

  const buf = Buffer.from(fileRes.data);

  if (buf.length > 4 && buf.subarray(0, 4).toString('ascii') === '%PDF') {
    return buf;
  }

  // 非 PDF 回應以 JSON 解析。
  const textContent = buf.toString('utf8');
  console.log('[社宅PDF] GetPaymentFileUrl 非直接 PDF，回傳內容:', textContent);

  let json;
  try {
    json = JSON.parse(textContent);
  } catch (e) {
    throw new Error(`伺服器回傳非 PDF 格式 (${buf.length} bytes)`);
  }

  if (json.Success && typeof json.Data === 'string' && json.Data.trim()) {
    let fileUrl = json.Data.trim();
    if (fileUrl.startsWith('/')) {
      fileUrl = `https://socialhousing.taichung.gov.tw${fileUrl}`;
    } else if (!fileUrl.startsWith('http')) {
      fileUrl = `${HOUSING_CONFIG.API_BASE}/${fileUrl}`;
    }

    console.log('[社宅PDF] 正在從真實網址下載 PDF:', fileUrl);
    const realPdfRes = await client.get(fileUrl, { responseType: 'arraybuffer' });
    return Buffer.from(realPdfRes.data);
  }

  throw new Error(json.Message || '無法取得繳費單 PDF 網址');
}

// 社宅 API
app.get('/api/social-housing/profile', (req, res) => {
  const cfEmail = req.get('cf-access-authenticated-user-email');
  const isLocalDev = process.env.NODE_ENV !== 'production' && req.socket.remoteAddress === '127.0.0.1' && process.env.DEV_EMAIL;
  const email = (cfEmail || isLocalDev || '').trim().toLowerCase();
  const user = email ? getPermissionsData().users[email] : null;
  if (email !== SUPER_ADMIN && !user?.tabs?.includes('social_housing') && !user?.permissions?.social_housing?.read) {
    return res.status(403).json({ error: '無社宅查詢權限' });
  }
  res.set('Cache-Control', 'private, no-store');
  res.json({ label: HOUSING_CONFIG.LABEL, applicationId: HOUSING_CONFIG.APPLICATION_ID });
});


// 手動登入用的驗證碼圖片
app.get('/api/social-housing/manual-captcha', async (req, res) => {
  try {
    const jar = new CookieJar();
    const client = wrapper(axios.create({
      jar,
      withCredentials: true,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Origin': 'https://17zu.taichung.gov.tw',
        'Referer': 'https://17zu.taichung.gov.tw/'
      }
    }));

    const nowIso = new Date().toISOString();
    const captchaUrl = `${HOUSING_CONFIG.API_BASE}/Login/Captcha?date=${encodeURIComponent(nowIso)}`;
    const imgRes = await client.get(captchaUrl, { responseType: 'arraybuffer' });

    // 手動登入時沿用此請求的 Cookie。
    global.manualHousingClient = client;

    res.json({
      success: true,
      image: `data:image/jpeg;base64,${Buffer.from(imgRes.data).toString('base64')}`
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/social-housing/manual-login', async (req, res) => {
  try {
    const { code } = req.body;
    const client = global.manualHousingClient;
    if (!client) throw new Error('登入 Session 逾時，請重新整理');

    const payload = {
      CaptchaCode: String(code).trim(),
      DeviceName: "pwa_household",
      TimeSpan: new Date().toISOString(),
      UserId: HOUSING_CONFIG.USERNAME,
      UserPwd: HOUSING_CONFIG.PASSWORD
    };

    const loginRes = await client.post(`${HOUSING_CONFIG.API_BASE}/api/PWALogin/PWAHouseHoldLogin`, payload, {
      headers: { 'Content-Type': 'application/json' }
    });

    if (loginRes.data && loginRes.data.Success === true && loginRes.data.StatusCode === 1) {
      const token = loginRes.data.Data;
      const bearerToken = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
      client.defaults.headers.common['Authorization'] = bearerToken;

      cachedHousingClient = client;
      cachedAuthToken = bearerToken;

      res.json({ success: true, message: '手動認證成功！' });
    } else {
      res.status(400).json({ success: false, message: loginRes.data?.Message || '驗證碼錯誤' });
    }
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 包裹查詢
app.get('/api/social-housing/package', async (req, res) => {
  try {
    let client = await getHousingSession(false);
    const deliveryApiUrl = `${HOUSING_CONFIG.API_BASE}${HOUSING_CONFIG.DELIVERY_PATH}`;

    console.log('[社宅包裹] 正在取得包裹清單...');
    
    let deliveryRes;
    try {
      deliveryRes = await client.get(deliveryApiUrl);
    } catch (apiErr) {
      // 若 Token 過期 (401)，自動強制重登一次！
      if (apiErr.response && apiErr.response.status === 401) {
        console.warn('[社宅包裹] 快取 Token 已過期，正在自動重新登入刷新...');
        cachedHousingClient = null;
        cachedAuthToken = null;
        client = await getHousingSession(true);
        deliveryRes = await client.get(deliveryApiUrl);
      } else {
        throw apiErr;
      }
    }

    let rawList = [];
    if (deliveryRes.data && Array.isArray(deliveryRes.data.Data)) {
      rawList = deliveryRes.data.Data;
    }

    // 篩選出「未領取」的包裹
    const uncollected = rawList.filter(item => {
      return !item.DT_RECEIVE && item.NM_STATUS !== '已領取';
    });

    console.log(`[社宅包裹] 歷史總包裹: ${rawList.length} 件，目前未領取: ${uncollected.length} 件`);

    const items = uncollected.map(item => ({
      room: item.NO_HOUSE || HOUSING_CONFIG.ROOM,
      type: item.NM_KIND || '包裹-一般',
      location: item.NM_STORE || '包裹收發室',
      count: item.QT_NUM || 1,
      deliveryNo: item.NO_DELIVERY,
      date: item.DT_ROC_DELIVERY || ''
    }));

    res.json({
      success: true,
      hasPackage: items.length > 0,
      barcodeText: items.length > 0 ? (items[0].room || HOUSING_CONFIG.ROOM) : '',
      items: items
    });
  } catch (error) {
    console.error('[社宅包裹讀取失敗]:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// 透過 SSE 回傳包裹查詢進度。
app.get('/api/social-housing/package-stream', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendProgress = (step, detail = '') => {
    res.write(`data: ${JSON.stringify({ type: 'progress', step, detail })}\n\n`);
  };

  try {
    sendProgress('檢查社宅連線憑證中...');
    
    let client = cachedHousingClient;
    
    // 如果沒有有效快取，開始自動登入流程
    if (!client || !cachedAuthToken) {
      sendProgress('連線初始化：準備進行自動辨識與登入...');
      
      const jar = new CookieJar();
      client = wrapper(axios.create({
        jar,
        withCredentials: true,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Origin': 'https://17zu.taichung.gov.tw',
          'Referer': 'https://17zu.taichung.gov.tw/',
          'Accept': 'application/json, text/plain, */*'
        }
      }));

      let loginSuccess = false;
      let attempts = 0;
      const maxAttempts = 8;

      while (!loginSuccess && attempts < maxAttempts) {
        attempts++;
        sendProgress(`正在抓取驗證碼圖片 (第 ${attempts}/${maxAttempts} 次)...`);

        const nowIso = new Date().toISOString();
        const captchaUrl = `${HOUSING_CONFIG.API_BASE}/Login/Captcha?date=${encodeURIComponent(nowIso)}`;
        const captchaRes = await client.get(captchaUrl, { responseType: 'arraybuffer' });

        sendProgress('ddddocr (ONNX) 深度學習模型辨識中...');
        const captchaCode = await recognizeCaptchaRobust(Buffer.from(captchaRes.data));
        
        sendProgress(`驗證碼辨識結果: [${captchaCode}] (長度: ${captchaCode.length})`);

        if (captchaCode.length !== 5) {
          sendProgress('辨識長度不符 5 碼，自動換一張新驗證碼重試...');
          await new Promise(r => setTimeout(r, 400));
          continue;
        }

        sendProgress('正在發送身分驗證與登入請求...');
        const payload = {
          CaptchaCode: captchaCode,
          DeviceName: "pwa_household",
          TimeSpan: new Date().toISOString(),
          UserId: HOUSING_CONFIG.USERNAME,
          UserPwd: HOUSING_CONFIG.PASSWORD
        };

        const loginUrl = `${HOUSING_CONFIG.API_BASE}/api/PWALogin/PWAHouseHoldLogin`;
        const loginRes = await client.post(loginUrl, payload, { headers: { 'Content-Type': 'application/json' } });

        if (loginRes.data && loginRes.data.Success === true && loginRes.data.StatusCode === 1) {
          const token = loginRes.data.Data;
          const bearerToken = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
          client.defaults.headers.common['Authorization'] = bearerToken;

          cachedHousingClient = client;
          cachedAuthToken = bearerToken;
          loginSuccess = true;
          sendProgress('🎉 社宅系統登入成功！已取得安全授權 Token');
          break;
        } else {
          sendProgress(`登入未通過 (${loginRes.data?.Message || '驗證碼微小誤差'})，換下一張重試...`);
          await new Promise(r => setTimeout(r, 500));
        }
      }

      if (!loginSuccess) {
        throw new Error('連續多次辨識未通過，請點選重新整理按鈕重試');
      }
    } else {
      sendProgress('⚡ 偵測到有效授權快取，免輸入驗證碼秒速連線！');
    }

    // 取得包裹清單
    sendProgress('正在查詢包裹清單...');
    const deliveryApiUrl = `${HOUSING_CONFIG.API_BASE}${HOUSING_CONFIG.DELIVERY_PATH}`;
    
    let deliveryRes;
    try {
      deliveryRes = await client.get(deliveryApiUrl);
    } catch (apiErr) {
      if (apiErr.response && apiErr.response.status === 401) {
        sendProgress('Token 已逾期，正在清除快取重新自動登入...');
        cachedHousingClient = null;
        cachedAuthToken = null;
        res.write(`data: ${JSON.stringify({ type: 'error', error: '憑證過期，請重新整理' })}\n\n`);
        return res.end();
      }
      throw apiErr;
    }

    sendProgress('正在解析未領取包裹與產生管理室掃描條碼...');
    let rawList = [];
    if (deliveryRes.data && Array.isArray(deliveryRes.data.Data)) {
      rawList = deliveryRes.data.Data;
    }

    const uncollected = rawList.filter(item => !item.DT_RECEIVE && item.NM_STATUS !== '已領取');
    sendProgress(`查詢完成！歷史總計 ${rawList.length} 件，目前待領包裹: ${uncollected.length} 件`);

    const items = uncollected.map(item => ({
      room: item.NO_HOUSE || HOUSING_CONFIG.ROOM,
      type: item.NM_KIND || '包裹-一般',
      location: item.NM_STORE || '包裹收發室',
      count: item.QT_NUM || 1,
      deliveryNo: item.NO_DELIVERY,
      date: item.DT_ROC_DELIVERY || '',
      logistics: item.NM_LOGCP || '—'
    }));

    // 發送最終完成資料
    res.write(`data: ${JSON.stringify({
      type: 'complete',
      success: true,
      hasPackage: items.length > 0,
      barcodeText: items.length > 0 ? (items[0].room || HOUSING_CONFIG.ROOM) : '',
      items: items
    })}\n\n`);

    res.end();
  } catch (error) {
    sendProgress(`❌ 發生異常: ${error.message}`);
    res.write(`data: ${JSON.stringify({ type: 'error', error: error.message })}\n\n`);
    res.end();
  }
});

// 舊版包裹路由。保留註冊順序，前面的同一路徑處理器先執行。
app.get('/api/social-housing/package', async (req, res) => {
  let browserInstance = null;
  try {
    if (!HOUSING_CONFIG.USERNAME || HOUSING_CONFIG.USERNAME === '你的身分證字號') {
      return res.status(400).json({ success: false, error: '尚未在 server.js 設定社宅身分證字號與密碼' });
    }
    const { browser, page } = await getHousingPageSession();
    browserInstance = browser;

    await page.goto('https://17zu.taichung.gov.tw/Household/MyBuild/MyPackageIn', { waitUntil: 'networkidle2' });

    // 抓取領取明細表格
    const items = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('table tbody tr, .package-list .row'));
      return rows.map(r => {
        const cols = Array.from(r.querySelectorAll('td, div')).map(c => c.innerText.trim());
        return {
          room: cols[0] || '',
          type: cols[1] || '',
          location: cols[2] || '',
          count: cols[3] || ''
        };
      }).filter(i => i.room && !i.room.includes('戶號'));
    });

    // 抓取條碼圖檔 (Base64)
    let barcodeImg = null;
    const barcodeEl = await page.$('img[src*="Barcode"], .barcode img, svg.barcode');
    if (barcodeEl) {
      const buffer = await barcodeEl.screenshot();
      barcodeImg = `data:image/png;base64,${buffer.toString('base64')}`;
    }

    await browser.close();
    res.json({
      success: true,
      hasPackage: items.length > 0,
      barcode: barcodeImg,
      items: items
    });
  } catch (err) {
    console.error('[Package Error 完整錯誤原因]:', err);
    res.status(500).json({ success: false, error: err.message || '抓取包裹失敗' });
  }
});

// 透過 SSE 回傳租金查詢進度。
app.get('/api/social-housing/rent-stream', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendProgress = (step) => {
    res.write(`data: ${JSON.stringify({ type: 'progress', step })}\n\n`);
  };

  try {
    sendProgress('檢查社宅連線憑證中...');

    let client = cachedHousingClient;

    // 若無快取或 Token 失效，執行自動辨識登入
    if (!client || !cachedAuthToken) {
      sendProgress('連線初始化：準備進行自動辨識與登入...');

      const jar = new CookieJar();
      client = wrapper(axios.create({
        jar,
        withCredentials: true,
        timeout: 10000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Origin': 'https://17zu.taichung.gov.tw',
          'Referer': 'https://17zu.taichung.gov.tw/',
          'Accept': 'application/json, text/plain, */*'
        }
      }));

      let loginSuccess = false;
      let attempts = 0;
      const maxAttempts = 8;

      while (!loginSuccess && attempts < maxAttempts) {
        attempts++;
        sendProgress(`正在抓取驗證碼圖片 (第 ${attempts}/${maxAttempts} 次)...`);

        const nowIso = new Date().toISOString();
        const captchaUrl = `${HOUSING_CONFIG.API_BASE}/Login/Captcha?date=${encodeURIComponent(nowIso)}`;
        const captchaRes = await client.get(captchaUrl, { responseType: 'arraybuffer' });

        sendProgress('ddddocr (ONNX) 深度學習模型辨識中...');
        const captchaCode = await recognizeCaptchaRobust(Buffer.from(captchaRes.data));
        sendProgress(`驗證碼辨識結果: [${captchaCode}] (長度: ${captchaCode.length})`);

        if (captchaCode.length !== 5) {
          sendProgress('辨識長度不符 5 碼，自動換一張新驗證碼重試...');
          await new Promise(r => setTimeout(r, 400));
          continue;
        }

        sendProgress('正在發送身分驗證與登入請求...');
        const payload = {
          CaptchaCode: captchaCode,
          DeviceName: "pwa_household",
          TimeSpan: new Date().toISOString(),
          UserId: HOUSING_CONFIG.USERNAME,
          UserPwd: HOUSING_CONFIG.PASSWORD
        };

        const loginUrl = `${HOUSING_CONFIG.API_BASE}/api/PWALogin/PWAHouseHoldLogin`;
        const loginRes = await client.post(loginUrl, payload, { headers: { 'Content-Type': 'application/json' } });

        if (loginRes.data && loginRes.data.Success === true && loginRes.data.StatusCode === 1) {
          const token = loginRes.data.Data;
          const bearerToken = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
          client.defaults.headers.common['Authorization'] = bearerToken;

          cachedHousingClient = client;
          cachedAuthToken = bearerToken;
          loginSuccess = true;
          sendProgress('🎉 社宅系統登入成功！已取得安全授權 Token');
          break;
        } else {
          sendProgress(`登入未通過 (${loginRes.data?.Message || '驗證碼微小誤差'})，換下一張重試...`);
          await new Promise(r => setTimeout(r, 500));
        }
      }

      if (!loginSuccess) {
        throw new Error('連續多次辨識未通過，請點選重新整理按鈕重試');
      }
    } else {
      sendProgress('⚡ 偵測到有效授權快取，免輸入驗證碼秒速連線！');
    }

    // 查詢房租帳單清單
    sendProgress('正在查詢房租帳單資料...');
    const paymentApiUrl = `${HOUSING_CONFIG.API_BASE}/api/PWAPayment/GetPaymentList`;

    const queryPayload = {
      NO_BUILD: "GOVTC016",
      NO_HOUSE: HOUSING_CONFIG.ROOM,
      NO_CUST: HOUSING_CONFIG.CUSTOMER_ID,
      DT_B: HOUSING_CONFIG.FALLBACK_PERIOD_START,
      DT_E: HOUSING_CONFIG.FALLBACK_PERIOD_END,
      NO_STATUS: "",
      YN_QUERY_DT: "Y"
    };

    let paymentRes = await client.post(paymentApiUrl, queryPayload, {
      headers: { 'Content-Type': 'application/json' }
    });

    const rawData = paymentRes.data?.Data || [];
    sendProgress(`成功取得帳單紀錄，共 ${rawData.length} 期歷史資料`);

    let bill = pickCurrentMonthBill(rawData);
    if (!bill) {
      bill = {
        DT_ROC_YM: HOUSING_CONFIG.FALLBACK_PERIOD,
        DT_ROC_EXPIRE: HOUSING_CONFIG.FALLBACK_DEADLINE,
        GN_AMT_TOT: HOUSING_CONFIG.FALLBACK_TOTAL,
        GN_PAYMENT_AMT_TOT: HOUSING_CONFIG.FALLBACK_CURRENT_AMOUNT,
        GN_DELAY_AMT_TOT: "0",
        SC_PAY: "未繳費",
        IS_PAY: false,
        DT_B: "2026-11-01T00:00:00",
        DT_E: "2026-11-30T00:00:00"
      };
    }

    sendProgress('正在解析費用明細與網銀轉帳帳號資訊...');
    const isPaid = (bill.SC_PAY === '已繳費') || (bill.IS_PAY === true && bill.SC_PAY !== '未繳費');
    const statusText = isPaid ? '已繳費' : '未繳費';

    const subItems = (bill.PaymentList || []).map(item => ({
      name: `${item.NM_ACC} (${item.DT_B} 至 ${item.DT_E})`,
      amount: item.GN_AMT_TOT || String(item.AMT_TOT || '')
    }));

    const dtB = bill.DT_B || '2026-11-01T00:00:00';
    const dtE = bill.DT_E || '2026-11-30T00:00:00';
    const previewUrl = `https://17zu.taichung.gov.tw/Household/Pay/PaySlip?DT_B=${encodeURIComponent(dtB)}&DT_E=${encodeURIComponent(dtE)}`;

    const bankInfo = await parseBankInfoFromPdf(client, {
      CD_HOUSE: "House",
      DT_B: dtB,
      DT_E: dtE,
      NO_ARCH: "D",
      NO_BUILD: "GOVTC016",
      NO_CUST: HOUSING_CONFIG.CUSTOMER_ID,
      NO_HOUSE: HOUSING_CONFIG.ROOM
    });

    sendProgress(`完成！當期: ${bill.DT_ROC_YM}，狀態: ${statusText}，應轉金額: NT$ ${bankInfo.transferAmount || HOUSING_CONFIG.FALLBACK_AMOUNT}`);

    // 發送完成資料
    res.write(`data: ${JSON.stringify({
      type: 'complete',
      success: true,
      rentData: {
        period: bill.DT_ROC_YM || HOUSING_CONFIG.FALLBACK_PERIOD,
        totalAmount: bill.GN_AMT_TOT || '10,500',
        currentAmount: bill.GN_PAYMENT_AMT_TOT || bill.GN_AMT_TOT || '10,500',
        delayAmount: bill.GN_DELAY_AMT_TOT || '0',
        deadline: bill.DT_ROC_EXPIRE || HOUSING_CONFIG.FALLBACK_DEADLINE,
        isPaid: isPaid,
        statusText: statusText,
        subItems: subItems,
        previewUrl: previewUrl,
        bankTransfer: {
          bankName: bankInfo.bankName || '臺灣銀行',
          bankCode: bankInfo.bankCode || '004',
          accountNumber: bankInfo.accountNumber || HOUSING_CONFIG.FALLBACK_BANK_ACCOUNT,
          amount: bankInfo.transferAmount || HOUSING_CONFIG.FALLBACK_AMOUNT
        }
      }
    })}\n\n`);

    res.end();
  } catch (error) {
    sendProgress(`❌ 發生異常: ${error.message}`);
    res.write(`data: ${JSON.stringify({ type: 'error', error: error.message })}\n\n`);
    res.end();
  }
});

// 租金帳單查詢
app.get('/api/social-housing/rent', async (req, res) => {
  try {
    let client = await getHousingSession(false);
    const paymentApiUrl = `${HOUSING_CONFIG.API_BASE}/api/PWAPayment/GetPaymentList`;

    console.log('[社宅繳費] 正在向社宅伺服器查詢帳單與銀行轉帳資訊...');

    const queryPayload = {
      NO_BUILD: "GOVTC016",
      NO_HOUSE: HOUSING_CONFIG.ROOM,
      NO_CUST: HOUSING_CONFIG.CUSTOMER_ID,
      DT_B: HOUSING_CONFIG.FALLBACK_PERIOD_START,
      DT_E: HOUSING_CONFIG.FALLBACK_PERIOD_END,
      NO_STATUS: "",
      YN_QUERY_DT: "Y"
    };

    let paymentRes = await client.post(paymentApiUrl, queryPayload, {
      headers: { 'Content-Type': 'application/json' }
    });

    const rawData = paymentRes.data?.Data || [];
    let bill = pickCurrentMonthBill(rawData);

    if (!bill) {
      bill = {
        DT_ROC_YM: HOUSING_CONFIG.FALLBACK_PERIOD,
        DT_ROC_EXPIRE: HOUSING_CONFIG.FALLBACK_DEADLINE,
        GN_AMT_TOT: HOUSING_CONFIG.FALLBACK_TOTAL,
        GN_PAYMENT_AMT_TOT: HOUSING_CONFIG.FALLBACK_CURRENT_AMOUNT,
        GN_DELAY_AMT_TOT: "0",
        SC_PAY: "未繳費",
        IS_PAY: false,
        DT_B: "2026-11-01T00:00:00",
        DT_E: "2026-11-30T00:00:00"
      };
    }

    const isPaid = (bill.SC_PAY === '已繳費') || (bill.IS_PAY === true && bill.SC_PAY !== '未繳費');
    const statusText = isPaid ? '已繳費' : '未繳費';

    const subItems = (bill.PaymentList || []).map(item => ({
      name: `${item.NM_ACC} (${item.DT_B} 至 ${item.DT_E})`,
      amount: item.GN_AMT_TOT || String(item.AMT_TOT || '')
    }));

    const dtB = bill.DT_B || '2026-11-01T00:00:00';
    const dtE = bill.DT_E || '2026-11-30T00:00:00';
    const previewUrl = `https://17zu.taichung.gov.tw/Household/Pay/PaySlip?DT_B=${encodeURIComponent(dtB)}&DT_E=${encodeURIComponent(dtE)}`;

    // 從繳費單取得網銀轉帳欄位。
    const bankInfo = await parseBankInfoFromPdf(client, {
      CD_HOUSE: "House",
      DT_B: dtB,
      DT_E: "2026-11-29",
      NO_ARCH: "D",
      NO_BUILD: "GOVTC016",
      NO_CUST: HOUSING_CONFIG.CUSTOMER_ID,
      NO_HOUSE: HOUSING_CONFIG.ROOM
    });

    res.json({
      success: true,
      rentData: {
        period: bill.DT_ROC_YM || HOUSING_CONFIG.FALLBACK_PERIOD,
        totalAmount: bill.GN_AMT_TOT || '10,500',
        currentAmount: bill.GN_PAYMENT_AMT_TOT || bill.GN_AMT_TOT || '10,500',
        delayAmount: bill.GN_DELAY_AMT_TOT || '0',
        deadline: bill.DT_ROC_EXPIRE || HOUSING_CONFIG.FALLBACK_DEADLINE,
        isPaid: isPaid,
        statusText: statusText,
        subItems: subItems,
        previewUrl: previewUrl,
        bankTransfer: {
          bankName: bankInfo.bankName || '臺灣銀行',
          bankCode: bankInfo.bankCode || '004',
          accountNumber: bankInfo.accountNumber || HOUSING_CONFIG.FALLBACK_BANK_ACCOUNT,
          amount: bankInfo.transferAmount || HOUSING_CONFIG.FALLBACK_AMOUNT
        }
      }
    });

  } catch (error) {
    console.error('[社宅繳費讀取失敗]:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// 舊版帳單路由。前面的同一路徑處理器先執行。
app.get('/api/social-housing/rent', async (req, res) => {
  try {
    let client = await getHousingSession(false);
    const paymentApiUrl = `${HOUSING_CONFIG.API_BASE}/api/PWAPayment/GetPaymentList`;

    console.log('[社宅繳費] 正在向社宅伺服器查詢帳單 (帶真實 Payload)...');

    const queryPayload = {
      NO_BUILD: "GOVTC016",
      NO_HOUSE: HOUSING_CONFIG.ROOM,
      NO_CUST: HOUSING_CONFIG.CUSTOMER_ID,
      DT_B: HOUSING_CONFIG.FALLBACK_PERIOD_START,
      DT_E: HOUSING_CONFIG.FALLBACK_PERIOD_END,
      NO_STATUS: "",
      YN_QUERY_DT: "Y"
    };

    let paymentRes;
    try {
      paymentRes = await client.post(paymentApiUrl, queryPayload, {
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/plain, */*'
        }
      });
    } catch (apiErr) {
      if (apiErr.response && apiErr.response.status === 401) {
        console.warn('[社宅繳費] Token 已逾期，自動重登刷新快取...');
        cachedHousingClient = null;
        cachedAuthToken = null;
        client = await getHousingSession(true);
        paymentRes = await client.post(paymentApiUrl, queryPayload, {
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/plain, */*'
          }
        });
      } else {
        throw apiErr;
      }
    }

    const rawData = paymentRes.data?.Data || [];
    console.log(`[社宅繳費] 成功取得紀錄，共 ${rawData.length} 筆帳單資料`);

    if (!rawData || rawData.length === 0) {
      return res.json({
        success: true,
        rentData: {
          period: '目前無帳單',
          totalAmount: '0',
          deadline: '—',
          isPaid: true,
          statusText: '已繳費',
          details: [],
          previewUrl: ''
        }
      });
    }

    // 取最新的一期帳單 (第 0 筆)
    const latestBill = rawData[0];

    // 精確狀態判斷：SC_PAY 為 "未繳費" 則 isPaid = false
    const isPaid = latestBill.SC_PAY === '已繳費' || (latestBill.IS_PAY === true && latestBill.SC_PAY !== '未繳費');
    const statusText = latestBill.SC_PAY || (isPaid ? '已繳費' : '未繳費');

    // 不管是否繳費，皆格式化明細清單
    const details = (latestBill.PaymentList || []).map(item => ({
      item: `${item.NM_ACC} (${item.DT_B} 至 ${item.DT_E})`,
      amount: item.GN_AMT_TOT || String(item.AMT_TOT)
    }));

    // 動態組成 PDF 預覽網址
    const dtB = latestBill.DT_B || '2026-11-01T00:00:00';
    const dtE = latestBill.DT_E || '2026-11-30T00:00:00';
    const previewUrl = `https://17zu.taichung.gov.tw/Household/Pay/PaySlip?DT_B=${encodeURIComponent(dtB)}&DT_E=${encodeURIComponent(dtE)}`;

    console.log(`[社宅繳費] 查詢成功！期別: ${latestBill.DT_ROC_YM}，狀態: ${statusText}，總額: NT$ ${latestBill.GN_AMT_TOT}`);

    res.json({
      success: true,
      rentData: {
        period: latestBill.DT_ROC_YM || HOUSING_CONFIG.FALLBACK_PERIOD,
        totalAmount: latestBill.GN_AMT_TOT || latestBill.GN_PAYMENT_AMT_TOT || '10,500',
        deadline: latestBill.DT_ROC_EXPIRE || HOUSING_CONFIG.FALLBACK_DEADLINE,
        isPaid: isPaid,
        statusText: statusText, // 只會是「未繳費」或「已繳費」
        details: details,       // 永遠顯示 4 項明細
        previewUrl: previewUrl
      }
    });

  } catch (error) {
    console.error('[社宅繳費讀取失敗]:', error.response?.data || error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// 繳費單 PDF
app.get('/api/social-housing/pdf-slip', async (req, res) => {
  try {
    let client = await getHousingSession(false);

    // 優先使用請求中的帳期，否則從帳單查詢日期範圍。
    let dtB = req.query.dt_b;
    let dtE = req.query.dt_e;

    if (!dtB || !dtE) {
      const paymentRes = await client.post(`${HOUSING_CONFIG.API_BASE}/api/PWAPayment/GetPaymentList`, {
        NO_BUILD: "GOVTC016",
        NO_HOUSE: HOUSING_CONFIG.ROOM,
        NO_CUST: HOUSING_CONFIG.CUSTOMER_ID,
        DT_B: HOUSING_CONFIG.FALLBACK_PERIOD_START,
        DT_E: HOUSING_CONFIG.FALLBACK_PERIOD_END,
        NO_STATUS: "",
        YN_QUERY_DT: "Y"
      }, { headers: { 'Content-Type': 'application/json' } });

      const latestBill = pickCurrentMonthBill(paymentRes.data?.Data);
      dtB = latestBill?.DT_B || "2026-11-01T00:00:00";
      dtE = latestBill?.DT_E || "2026-11-30T00:00:00";
    }

    console.log(`[社宅PDF] 正在請求真實 PDF (DT_B: ${dtB}, DT_E: ${dtE})...`);

    const pdfPayload = {
      CD_HOUSE: "House",
      DT_B: dtB,
      DT_E: dtE,
      NO_ARCH: "D",
      NO_BUILD: "GOVTC016",
      NO_CUST: HOUSING_CONFIG.CUSTOMER_ID,
      NO_HOUSE: HOUSING_CONFIG.ROOM
    };

    let pdfBuffer;
    try {
      pdfBuffer = await fetchRealPdfBuffer(client, pdfPayload);
    } catch (apiErr) {
      if (apiErr.response && apiErr.response.status === 401) {
        console.warn('[社宅PDF] Token 逾期，重新認證中...');
        cachedHousingClient = null;
        cachedAuthToken = null;
        client = await getHousingSession(true);
        pdfBuffer = await fetchRealPdfBuffer(client, pdfPayload);
      } else {
        throw apiErr;
      }
    }

    console.log('[社宅PDF] 成功接收 PDF 資料流，大小:', pdfBuffer.length, 'bytes');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="Social_Housing_Bill.pdf"');
    res.send(pdfBuffer);

  } catch (error) {
    console.error('[社宅PDF讀取失敗]:', error.message);
    res.status(500).send(`載入繳費單 PDF 失敗: ${error.message}`);
  }
});

// Home Assistant：Dyson
app.get('/api/dyson/status', async (req, res) => {
  const email = getRequestEmail(req);
  const permData = getPermissionsData();
  const user = permData.users[email];
  const isSuper = email === SUPER_ADMIN;

  if (!isSuper && !user?.tabs?.includes('dyson_fan') && !user?.permissions?.dyson_fan?.read) {
    return res.status(403).json({ error: '權限不足：無法訪問 Dyson 風扇' });
  }

  try {
    const haRes = await fetch(`${HA_CONFIG.BASE_URL}/api/states`, {
      headers: { 'Authorization': `Bearer ${HA_CONFIG.TOKEN}`, 'Content-Type': 'application/json' }
    });
    if (!haRes.ok) throw new Error(`HA 連線失敗: HTTP ${haRes.status}`);
    const allStates = await haRes.json();

    const dysonEntities = {};
    allStates.forEach(entity => {
      const eid = entity.entity_id.toLowerCase();
      if (eid.includes('dyson') || (entity.attributes?.friendly_name && entity.attributes.friendly_name.toLowerCase().includes('dyson'))) {
        dysonEntities[entity.entity_id] = entity;
      }
    });

    res.json({ success: true, entities: dysonEntities });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/dyson/control', async (req, res) => {
  const email = getRequestEmail(req);
  const permData = getPermissionsData();
  const user = permData.users[email];
  const isSuper = email === SUPER_ADMIN;

  if (!isSuper && !user?.permissions?.dyson_fan?.write) {
    return res.status(403).json({ success: false, error: '權限不足：您只有檢視權限，無法控制 Dyson 設備' });
  }

  const { domain, service, serviceData } = req.body;
  if (!domain || !service) return res.status(400).json({ error: '缺少 domain 或 service' });

  try {
    const haRes = await fetch(`${HA_CONFIG.BASE_URL}/api/services/${domain}/${service}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${HA_CONFIG.TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(serviceData || {})
    });
    const result = await haRes.json();
    res.json({ success: true, result });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/api/dyson/history', async (req, res) => {
  const { entity_id, hours = 24 } = req.query;
  if (!entity_id) return res.status(400).json({ error: '缺少 entity_id' });

  try {
    const startTime = new Date(Date.now() - hours * 3600 * 1000).toISOString();
    const haRes = await fetch(`${HA_CONFIG.BASE_URL}/api/history/period/${startTime}?filter_entity_id=${entity_id}&minimal_response`, {
      headers: { 'Authorization': `Bearer ${HA_CONFIG.TOKEN}`, 'Content-Type': 'application/json' }
    });
    const data = await haRes.json();
    res.json({ success: true, history: data[0] || [] });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// 正規化代理標頭或連線中的用戶端 IP。
const getClientIp = (req) => {
  let ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
  if (ip.includes('::ffff:')) ip = ip.split('::ffff:')[1];
  return ip === '::1' ? '127.0.0.1' : ip;
};

// 目前登入身分

app.get('/api/auth/me', async (req, res) => {
  try {
    const email = getRequestEmail(req);
    const permData = getPermissionsData();
    const clientIp = getClientIp(req);
    
    if (email === SUPER_ADMIN) {
      return res.json({ ...getSuperAdminPerm(permData.users[SUPER_ADMIN]?.nickname), clientIp });
    }
    let user = permData.users[email] || getDefaultUserPerm(email);
    res.json({ ...user, clientIp });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 區網與 SSH：由主機 ARP 表查找裝置 MAC。
const getClientMac = (clientIp) => {
  try {
    if (clientIp === '127.0.0.1' || clientIp === '::1') return 'LOCAL_SERVER';
    const arpData = fs.readFileSync('/proc/net/arp', 'utf-8');
    const lines = arpData.split('\n').slice(1);
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 6 && parts[0] === clientIp) {
        if (parts[3] !== '00:00:00:00:00:00' && parts[2] !== '0x0') {
          return parts[3].toUpperCase();
        }
      }
    }
  } catch (e) {}
  return null;
};

// 確認目標裝置是否接受 Portal 的 SSH 金鑰。
app.post('/api/tools/check-auth', async (req, res) => {
  ensureSshKeys();

  const { ip } = req.body;
  if (!ip) return res.json({ authorized: false });

  if (!fs.existsSync(PRIVATE_KEY_PATH)) {
    return res.json({ authorized: false, error: '伺服器缺少 SSH 私鑰檔案' });
  }

  const sshUser = 'Administrator';
  const command = `ssh -i "${PRIVATE_KEY_PATH}" -o StrictHostKeyChecking=no -o BatchMode=yes -o ConnectTimeout=2 ${sshUser}@${ip} "echo ok"`;

  exec(command, (error, stdout) => {
    if (!error && stdout.trim() === 'ok') {
      return res.json({ authorized: true });
    }
    res.json({ authorized: false });
  });
});

// 執行遠端關機
app.post('/api/tools/shutdown', async (req, res) => {
  ensureSshKeys();

  const email = getRequestEmail(req);
  const permData = getPermissionsData();
  const user = permData.users[email];
  if (email !== SUPER_ADMIN && !user?.permissions?.wol?.write) return res.status(403).json({ error: '權限不足' });
  
  const { ip, name } = req.body;
  if (!ip) return res.status(400).json({ success: false, error: '缺少 IP 位址' });

  if (!fs.existsSync(PRIVATE_KEY_PATH)) {
    return res.status(500).json({ success: false, error: '伺服器未找到私鑰' });
  }

  const sshUser = 'Administrator';
  const command = `ssh -i "${PRIVATE_KEY_PATH}" -o StrictHostKeyChecking=no -o ConnectTimeout=5 ${sshUser}@${ip} "shutdown /s /t 0"`;

  exec(command, (error, stdout, stderr) => {
    if (error) {
      console.error(`[Shutdown Error] ${ip}:`, stderr || error.message);
      return res.status(500).json({ success: false, error: `遠端關機失敗: ${stderr || error.message}` });
    }
    res.json({ success: true, message: `已成功向設備【${name || '設備'}】(${ip}) 發送關機指令！` });
  });
});

// 產生 Windows SSH 授權批次檔。
app.get('/api/tools/download-bat', (req, res) => {
  ensureSshKeys();

  let publicKey = '';
  try {
    if (fs.existsSync(PUBLIC_KEY_PATH)) {
      publicKey = fs.readFileSync(PUBLIC_KEY_PATH, 'utf8').replace(/[\r\n]+/g, '').trim();
    } else {
      return res.status(500).send('伺服器無法建立公鑰檔案，請檢查 web/data/ssh/ 目錄權限。');
    }
  } catch (e) {
    return res.status(500).send('讀取公鑰失敗: ' + e.message);
  }

  const psScript = `
$ErrorActionPreference = "Continue"
try {
    Write-Host "[1/5] 檢查並將目前網路設定檔改為「專用網路 (Private)」..." -ForegroundColor Cyan
    # 確保不會因為公用網路阻擋 Port 22 連線
    Get-NetConnectionProfile | Where-Object { $_.NetworkCategory -ne 'Private' } | ForEach-Object {
        Set-NetConnectionProfile -InterfaceIndex $_.InterfaceIndex -NetworkCategory Private
    }

    Write-Host "[2/5] 檢查並安裝 Windows OpenSSH Server..." -ForegroundColor Cyan
    $capability = Get-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 -ErrorAction SilentlyContinue
    if ($capability -and $capability.State -ne "Installed") {
        Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 -ErrorAction SilentlyContinue | Out-Null
    }
    
    Write-Host "[3/5] 啟動 SSH 服務並設為開機自動啟動..." -ForegroundColor Cyan
    Start-Service sshd -ErrorAction SilentlyContinue
    Set-Service -Name sshd -StartupType "Automatic" -ErrorAction SilentlyContinue
    
    # 確保防火牆開通 Port 22
    New-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -DisplayName "OpenSSH Server" -Enabled True -Direction Inbound -Protocol TCP -LocalPort 22 -ErrorAction SilentlyContinue | Out-Null
    
    Write-Host "[4/5] 檢查管理員帳戶狀態..." -ForegroundColor Cyan
    net user Administrator /active:yes 2>$null | Out-Null

    Write-Host "[5/5] 部署 Portal 專屬免密碼關機金鑰..." -ForegroundColor Cyan
    $sshDir = "$env:ProgramData\\ssh"
    if (!(Test-Path $sshDir)) {
        New-Item -ItemType Directory -Path $sshDir -Force | Out-Null
    }
    
    $authPath = "$sshDir\\administrators_authorized_keys"
    $pubKey = "${publicKey}"
    
    if (Test-Path $authPath) {
        $content = Get-Content $authPath -Raw
        if ($content -notlike "*$pubKey*") {
            Add-Content -Path $authPath -Value "\`r\`n$pubKey" -Encoding utf8
        }
    } else {
        Set-Content -Path $authPath -Value $pubKey -Encoding utf8
    }
    
    # 設定 OpenSSH 要求的極嚴格 ACL 權限 (S-1-5-32-544 = Administrators, S-1-5-18 = SYSTEM)
    icacls.exe $authPath /inheritance:r /grant "*S-1-5-32-544:F" /grant "*S-1-5-18:F" | Out-Null
    
    Write-Host ""
    Write-Host "===================================================" -ForegroundColor Green
    Write-Host "  恭喜！這台電腦已成功完成遠端關機與防火牆授權！" -ForegroundColor Green
    Write-Host "===================================================" -ForegroundColor Green
    Write-Host ""
} catch {
    Write-Host ""
    Write-Host ("[錯誤] 設定過程發生異常: " + $_) -ForegroundColor Red
    Write-Host ""
}
`;

  // PowerShell 的 EncodedCommand 使用 UTF-16LE。
  const base64Ps = Buffer.from(psScript, 'utf16le').toString('base64');

  const rawBat = `@echo off
chcp 65001 >nul
title Portal 遠端關機授權設定助手

:: 檢查管理員身分
net session >nul 2>&1
if %errorLevel% == 0 goto :ADMIN_RUN

:: 非管理員時自動觸發 UAC 提權，並以 /k 保持視窗
echo 正在請求系統管理員權限 (請在彈出的 UAC 視窗點選「是」)...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath 'cmd.exe' -ArgumentList '/k \"\"%~f0\"\"' -Verb RunAs"
exit /b

:ADMIN_RUN
cd /d "%~dp0"
cls
echo ===================================================
echo    正在為這台電腦配置 Portal 遠端關機授權...
echo ===================================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${base64Ps}

echo ===================================================
echo 設定程序執行完畢。請按任意鍵退出視窗...
echo ===================================================
pause >nul
exit
`;

  const batContent = rawBat.replace(/\r?\n/g, '\r\n');

  res.setHeader('Content-Disposition', 'attachment; filename="Portal_SSH_Setup.bat"');
  res.setHeader('Content-Type', 'application/x-msdos-program');
  res.send(batContent);
});

// 帳號與本機權限管理
app.get('/api/admin/accounts', async (req, res) => {
  try {
    const group = await fetchCFGroup();
    const permData = getPermissionsData();
    const cfEmails = [];
    (group.include || []).forEach(rule => {
      if (rule.email?.email) cfEmails.push(rule.email.email.toLowerCase().trim());
    });
    if (!cfEmails.includes(SUPER_ADMIN)) cfEmails.unshift(SUPER_ADMIN);
    cfEmails.forEach(email => {
      if (!permData.users[email]) permData.users[email] = getDefaultUserPerm(email);
    });
    savePermissionsData(permData);

    const accountsList = cfEmails.map(email => ({
      email,
      nickname: permData.users[email]?.nickname || (email === SUPER_ADMIN ? '超級管理員' : ''),
      isSuperAdmin: email === SUPER_ADMIN,
      tabs: permData.users[email]?.tabs || ['home', 'logout'],
      permissions: permData.users[email]?.permissions || getDefaultUserPerm(email).permissions
    }));
    res.json({ accounts: accountsList, groupName: group.name });
  } catch (e) { res.status(500).json({ error: '讀取 Cloudflare 名單失敗: ' + e.message }); }
});

app.post('/api/admin/accounts', async (req, res) => {
  const { email, nickname } = req.body;
  if (!email) return res.status(400).json({ error: '請提供 Email' });
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email.trim())) return res.status(400).json({ error: 'Email 格式不正確' });
  const targetEmail = email.trim().toLowerCase();

  try {
    const group = await fetchCFGroup();
    const currentInclude = group.include || [];
    if (currentInclude.some(r => r.email?.email?.toLowerCase() === targetEmail)) {
      return res.status(400).json({ error: '此 Email 已存在' });
    }
    currentInclude.push({ email: { email: targetEmail } });
    await updateCFGroupInclude(currentInclude);

    const permData = getPermissionsData();
    const newUser = getDefaultUserPerm(targetEmail);
    newUser.nickname = (nickname || '').trim();
    permData.users[targetEmail] = newUser;
    savePermissionsData(permData);
    res.json({ success: true, message: `帳號 ${targetEmail} 已新增` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/admin/accounts', async (req, res) => {
  const { originalEmail, email, nickname } = req.body;
  if (!originalEmail || !email) return res.status(400).json({ error: '缺少 Email 資料' });
  const oldEmail = originalEmail.trim().toLowerCase();
  const newEmail = email.trim().toLowerCase();
  if (oldEmail === SUPER_ADMIN && newEmail !== SUPER_ADMIN) return res.status(400).json({ error: '不可更改超級管理員 Email' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) return res.status(400).json({ error: '新 Email 格式不正確' });

  try {
    const permData = getPermissionsData();
    const userPerm = permData.users[oldEmail] || getDefaultUserPerm(oldEmail);
    if (oldEmail !== newEmail) {
      const group = await fetchCFGroup();
      let currentInclude = (group.include || []).filter(r => r.email?.email?.toLowerCase() !== oldEmail);
      currentInclude.push({ email: { email: newEmail } });
      await updateCFGroupInclude(currentInclude);
      delete permData.users[oldEmail];
      userPerm.email = newEmail;
    }
    userPerm.nickname = (nickname || '').trim();
    permData.users[newEmail] = userPerm;
    savePermissionsData(permData);
    res.json({ success: true, message: '帳號資訊已成功更新' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/admin/accounts', async (req, res) => {
  const { email } = req.body;
  const targetEmail = (email || '').trim().toLowerCase();
  if (targetEmail === SUPER_ADMIN) return res.status(400).json({ error: '不可刪除超級管理員帳號' });
  try {
    const group = await fetchCFGroup();
    let currentInclude = (group.include || []).filter(r => r.email?.email?.toLowerCase() !== targetEmail);
    await updateCFGroupInclude(currentInclude);
    const permData = getPermissionsData();
    delete permData.users[targetEmail];
    savePermissionsData(permData);
    res.json({ success: true, message: `已移除 ${targetEmail}` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/admin/permissions', async (req, res) => {
  const { email, tabs, permissions } = req.body;
  const targetEmail = (email || '').trim().toLowerCase();
  if (targetEmail === SUPER_ADMIN) return res.json({ success: true, message: '超級管理員權限一律強制全開' });
  try {
    const permData = getPermissionsData();
    if (!permData.users[targetEmail]) permData.users[targetEmail] = getDefaultUserPerm(targetEmail);
    permData.users[targetEmail].tabs = Array.from(new Set(['home', 'logout', ...(tabs || [])]));
    permData.users[targetEmail].permissions = permissions;
    savePermissionsData(permData);
    res.json({ success: true, message: `帳號 ${targetEmail} 權限已更新` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// NAS 系統指標

app.get('/api/metrics', async (req, res) => {
  const email = getRequestEmail(req);
  const permData = getPermissionsData();
  const user = permData.users[email];
  const isSuper = email === SUPER_ADMIN;
  if (!isSuper && !user?.permissions?.disk?.read && !user?.permissions?.sys_load?.read && !user?.permissions?.net_bandwidth?.read) {
    return res.json({ cpu: 0, ram: { total: 0, used: 0, percent: 0 }, disk: { total: 0, used: 0, free: 0, percent: 0 }, network: { rx_bytes: 0, tx_bytes: 0 }, temperature: 0 });
  }
  try {
    const [cpuLoad, mem, fsSizes, netStats, cpuTemp] = await Promise.all([si.currentLoad(), si.mem(), si.fsSize(), si.networkStats(), si.cpuTemperature()]);
    const vol1 = fsSizes.find(f => f.mount === '/volume1' || f.mount === '/host_volume1' || f.fs.includes('volume_1') || f.fs.includes('vg1')) || fsSizes[0];
    let totalDisk = vol1 ? vol1.size : 0, usedDisk = vol1 ? vol1.used : 0, freeDisk = vol1 ? vol1.available : 0;
    let rxSec = 0, txSec = 0;
    netStats.forEach(n => { rxSec += n.rx_sec || 0; txSec += n.tx_sec || 0; });
    res.json({
      cpu: Math.round(cpuLoad.currentLoad),
      ram: { total: mem.total, used: mem.active, percent: Math.round((mem.active / mem.total) * 100) },
      disk: { total: totalDisk, used: usedDisk, free: freeDisk, percent: totalDisk ? Math.round((usedDisk / totalDisk) * 100) : 0 },
      network: { rx_bytes: rxSec, tx_bytes: txSec },
      temperature: cpuTemp.main || 42
    });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Docker 快取與背景採樣
let cachedDockerList = [];
let cachedDockerGroups = {};
let isUpdatingDocker = false;

const containerNetHistory = {};

const updateDockerStatsInBackground = async () => {
  if (isUpdatingDocker) return;
  isUpdatingDocker = true;

  try {
    const containers = await docker.listContainers({ all: true });

    const list = await Promise.all(containers.map(async (c) => {
      const name = c.Names[0].replace('/', '');
      const stack = c.Labels['com.docker.compose.project'] || '獨立容器';
      
      const old = cachedDockerList.find(item => item.id === c.Id);
      let cpuPercent = old ? old.cpu : 0.0;
      let memUsage = old ? old.mem : 0;
      let netRx = old ? old.netRx : 0;
      let netTx = old ? old.netTx : 0;

      if (c.State === 'running') {
        try {
          const container = docker.getContainer(c.Id);
          const statsPromise = container.stats({ stream: false });
          const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3500));
          const s = await Promise.race([statsPromise, timeoutPromise]);

          if (s && s.cpu_stats) {
            const cpuDelta = s.cpu_stats.cpu_usage.total_usage - (s.precpu_stats?.cpu_usage?.total_usage || 0);
            const systemDelta = (s.cpu_stats.system_cpu_usage || 0) - (s.precpu_stats?.system_cpu_usage || 0);
            const onlineCpus = s.cpu_stats.online_cpus || (s.cpu_stats.cpu_usage.percpu_usage ? s.cpu_stats.cpu_usage.percpu_usage.length : 1);
            if (systemDelta > 0.0 && cpuDelta > 0.0) {
              cpuPercent = parseFloat(((cpuDelta / systemDelta) * onlineCpus * 100.0).toFixed(2));
            }

            memUsage = s.memory_stats?.usage || 0;

            if (s.networks) {
              let totalRxBytes = 0;
              let totalTxBytes = 0;
              Object.values(s.networks).forEach(net => {
                totalRxBytes += net.rx_bytes || 0;
                totalTxBytes += net.tx_bytes || 0;
              });

              const now = Date.now();
              // 累計位元組的差值除以間隔秒數，得到目前速率。
              const prev = containerNetHistory[c.Id];

              if (prev && prev.time) {
                const timeDeltaSec = (now - prev.time) / 1000;
                if (timeDeltaSec > 0) {
                  netRx = Math.max(0, Math.round((totalRxBytes - prev.rx) / timeDeltaSec));
                  netTx = Math.max(0, Math.round((totalTxBytes - prev.tx) / timeDeltaSec));
                }
              } else {
                netRx = 0;
                netTx = 0;
              }

              containerNetHistory[c.Id] = { rx: totalRxBytes, tx: totalTxBytes, time: now };
            }
          }
        } catch (e) {}
      } else {
        cpuPercent = 0.0;
        memUsage = 0;
        netRx = 0;
        netTx = 0;
        delete containerNetHistory[c.Id];
      }

      return {
        id: c.Id,
        name,
        stack,
        state: c.State,
        status: c.Status,
        cpu: cpuPercent,
        mem: memUsage,
        netRx,
        netTx
      };
    }));

    const groups = {};
    list.forEach(c => { (groups[c.stack] = groups[c.stack] || []).push(c); });

    cachedDockerList = list;
    cachedDockerGroups = groups;
  } catch (err) {
    // 本機未提供 Docker socket 時略過 ENOENT。
    if (err.code !== 'ENOENT') {
      console.error('Docker 背景更新錯誤:', err.message);
    }
  } finally {
    isUpdatingDocker = false;
  }
};

setInterval(updateDockerStatsInBackground, 3000);
updateDockerStatsInBackground();

// 比對 Portal 本身的容器 ID，供重啟流程使用。
const getSelfContainerId = () => {
  try {
    const mountinfo = fs.readFileSync('/proc/self/mountinfo', 'utf8');
    let match = mountinfo.match(/containers\/([a-f0-9]{64})\//);
    if (match) return match[1];

    const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8');
    match = cgroup.match(/(?:docker-|docker\/)([a-f0-9]{64})/);
    if (match) return match[1];
  } catch (e) {}

  return require('os').hostname();
};

// Docker 容器清單、日誌與控制
app.get('/api/docker/list', async (req, res) => {
  const email = getRequestEmail(req);
  const permData = getPermissionsData();
  const user = permData.users[email];
  const isSuper = email === SUPER_ADMIN;
  
  if (!isSuper && !user?.permissions?.docker_status?.read && !user?.permissions?.docker_log?.read) {
    return res.json({ list: [], groups: {} });
  }

  if (cachedDockerList.length === 0) {
    await updateDockerStatsInBackground();
  }

  res.json({ list: cachedDockerList, groups: cachedDockerGroups });
});

app.get('/api/docker/logs/:id', async (req, res) => {
  const email = getRequestEmail(req);
  const permData = getPermissionsData();
  const user = permData.users[email];
  if (email !== SUPER_ADMIN && !user?.permissions?.docker_log?.read) return res.status(403).json({ error: '無檢視日誌權限' });

  try {
    const container = docker.getContainer(req.params.id);
    const logsBuffer = await container.logs({ stdout: true, stderr: true, tail: 200, timestamps: true });
    let logString = '';
    if (Buffer.isBuffer(logsBuffer)) {
      let offset = 0, tempStr = '';
      try {
        while (offset < logsBuffer.length) {
          if (offset + 8 <= logsBuffer.length) {
            const size = logsBuffer.readUInt32BE(offset + 4);
            if (offset + 8 + size <= logsBuffer.length) {
              tempStr += logsBuffer.toString('utf-8', offset + 8, offset + 8 + size);
              offset += 8 + size;
              continue;
            }
          }
          break;
        }
        if (tempStr.length > 0) logString = tempStr;
      } catch (e) {}
      if (!logString.trim()) logString = logsBuffer.toString('utf-8');
    } else { logString = String(logsBuffer); }
    logString = logString.replace(/[\x00-\x08\x0B-\x0C\x0E-\x1A\x1C-\x1F\x7F]/g, '');
    res.json({ logs: logString || '（此容器目前尚無日誌記錄）' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/docker/action', async (req, res) => {
  const email = getRequestEmail(req);
  const permData = getPermissionsData();
  const user = permData.users[email];
  
  if (email !== SUPER_ADMIN && !user?.permissions?.docker_status?.write) {
    return res.status(403).json({ success: false, error: '權限不足' });
  }
  
  const { id, action } = req.body;
  try {
    const container = docker.getContainer(id);
    
    if (action === 'start') {
      await container.start();
      res.json({ success: true, message: `容器已成功啟動` });
    } 
    else if (action === 'stop') {
      res.json({ success: true, message: `已送出停止指令，容器準備執行...` });
      setTimeout(async () => {
        try { await container.stop(); } catch (e) {}
      }, 1000);
    } 
    else if (action === 'restart') {
      const selfId = getSelfContainerId();
      
      if (id.startsWith(selfId) || selfId.startsWith(id)) {
        console.log('偵測到本體重啟請求，準備變更策略並結束行程...');
        try { await container.update({ RestartPolicy: { Name: 'unless-stopped' } }); } catch (e) {}
        res.json({ success: true, message: '已送出本體重啟指令，系統將於幾秒後自動恢復...' });
        
        setTimeout(() => {
          process.exit(0);
        }, 1500);

      } else {
        res.json({ success: true, message: `已送出重啟指令，容器準備執行...` });
        setTimeout(async () => {
          try { await container.restart(); } catch (e) { console.error('Restart failed', e); }
        }, 1000);
      }
    }
  } catch (err) { 
    res.status(500).json({ success: false, error: err.message }); 
  }
});

// 書籤
app.get('/api/bookmarks', (req, res) => {
  const email = getRequestEmail(req);
  const permData = getPermissionsData();
  const user = permData.users[email];
  const isSuper = email === SUPER_ADMIN;
  if (!isSuper && !user?.permissions?.bookmarks?.read) return res.json([]);
  const allBookmarks = JSON.parse(fs.readFileSync(BOOKMARKS_FILE, 'utf-8'));
  const allowedIds = user?.permissions?.bookmarks?.allowedIds || ['all'];
  if (isSuper || allowedIds.includes('all')) return res.json(allBookmarks);
  res.json(allBookmarks.filter(b => allowedIds.includes(String(b.id))));
});

app.post('/api/bookmarks', (req, res) => {
  const email = getRequestEmail(req);
  const permData = getPermissionsData();
  const user = permData.users[email];
  if (email !== SUPER_ADMIN && !user?.permissions?.bookmarks?.write) {
    return res.status(403).json({ error: '權限不足' });
  }
  fs.writeFileSync(BOOKMARKS_FILE, JSON.stringify(req.body, null, 2));
  res.json({ success: true });
});

// Wake-on-LAN 裝置與網路工具
app.get('/api/wol/list', async (req, res) => {
  try {
    const email = getRequestEmail(req);
    const permData = getPermissionsData();
    const user = permData.users[email];
    const isSuper = email === SUPER_ADMIN;
    if (!isSuper && !user?.permissions?.wol?.read) return res.json([]);
    const devices = JSON.parse(fs.readFileSync(WOL_FILE, 'utf-8'));
    const allowedIds = user?.permissions?.wol?.allowedIds || ['all'];
    const filtered = (isSuper || allowedIds.includes('all')) ? devices : devices.filter(d => allowedIds.includes(String(d.id)));
    const checked = await Promise.all(filtered.map(async (dev) => {
      if (!dev.ip) return { ...dev, alive: false };
      const resPing = await ping.promise.probe(dev.ip, { timeout: 1 });
      return { ...dev, alive: resPing.alive };
    }));
    res.json(checked);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/wol/list', (req, res) => {
  const email = getRequestEmail(req);
  const permData = getPermissionsData();
  const user = permData.users[email];
  if (email !== SUPER_ADMIN && !user?.permissions?.wol?.write) return res.status(403).json({ error: '權限不足' });
  fs.writeFileSync(WOL_FILE, JSON.stringify(req.body, null, 2));
  res.json({ success: true });
});

app.post('/api/tools/wol', (req, res) => {
  const email = getRequestEmail(req);
  const permData = getPermissionsData();
  const user = permData.users[email];
  if (email !== SUPER_ADMIN && !user?.permissions?.wol?.read) return res.status(403).json({ error: '權限不足' });
  const { mac, ip, name } = req.body;
  wol.wake(mac, (err) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true, message: `已向【${name || '設備'}】(MAC: ${mac || '未知'}) 發送喚醒封包` });
  });
});

app.get('/api/tools/scan-lan', (req, res) => {
  try {
    const arpData = fs.readFileSync('/proc/net/arp', 'utf-8');
    const lines = arpData.split('\n').slice(1);
    const devices = [];
    lines.forEach(line => {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 6 && parts[3] !== '00:00:00:00:00:00' && parts[2] !== '0x0') {
        devices.push({ ip: parts[0], mac: parts[3].toUpperCase() });
      }
    });
    res.json(devices);
  } catch (err) { res.status(500).json({ error: '無法掃描內網 ARP' }); }
});

app.post('/api/tools/ping', async (req, res) => {
  const email = getRequestEmail(req);
  const permData = getPermissionsData();
  const user = permData.users[email];
  if (email !== SUPER_ADMIN && !user?.permissions?.ping?.read) return res.status(403).json({ error: '權限不足' });
  const { host } = req.body;
  const result = await ping.promise.probe(host, { timeout: 2 });
  res.json({ host, alive: result.alive, time: result.time });
});

// Home Assistant：電視遙控

app.get('/api/tv/list', async (req, res) => {
  try {
    const haRes = await fetch(`${HA_CONFIG.BASE_URL}/api/states`, {
      headers: { 'Authorization': `Bearer ${HA_CONFIG.TOKEN}`, 'Content-Type': 'application/json' }
    });
    if (!haRes.ok) throw new Error(`HA 連線失敗: HTTP ${haRes.status}`);
    const allStates = await haRes.json();

    const tvList = allStates
      .filter(entity => entity.entity_id.startsWith('remote.') && !entity.entity_id.includes('dyson'))
      .map(entity => ({
        id: entity.entity_id,
        name: entity.attributes?.friendly_name || entity.entity_id,
        entity_id: entity.entity_id,
        state: entity.state
      }));

    res.json(tvList);
  } catch (e) {
    console.error('[HA TV List] 讀取失敗:', e.message);
    res.json([]);
  }
});

app.post('/api/tv/control', async (req, res) => {
  const email = getRequestEmail(req);
  const permData = getPermissionsData();
  const user = permData.users[email];
  const isSuper = email === SUPER_ADMIN;

  if (!isSuper && !user?.permissions?.tv_remote?.write) {
    return res.status(403).json({ success: false, error: '權限不足：無法控制電視' });
  }

  const { command, type, entity_id } = req.body;
  if (!entity_id) return res.status(400).json({ success: false, error: '缺少電視實體 ID' });

  try {
    let domain = 'remote';
    let service = 'send_command';
    let serviceData = { entity_id };

    if (type === 'power_on') {
      service = 'turn_on';
    } else if (type === 'power_off') {
      service = 'turn_off';
    } else if (type === 'key') {
      const keyMap = {
        19: 'DPAD_UP',
        20: 'DPAD_DOWN',
        21: 'DPAD_LEFT',
        22: 'DPAD_RIGHT',
        23: 'DPAD_CENTER',
        4:  'BACK',
        3:  'HOME',
        24: 'VOLUME_UP',
        25: 'VOLUME_DOWN',
        164:'VOLUME_MUTE',
        89: 'MEDIA_REWIND',
        90: 'MEDIA_FAST_FORWARD',
        85: 'MEDIA_PLAY_PAUSE'
      };
      serviceData.command = [keyMap[command] || 'DPAD_CENTER'];
    } else if (type === 'launch') {
      service = 'turn_on';
      const appMap = {
        youtube: 'https://www.youtube.com',
        netflix: 'https://www.netflix.com/title',
        disney:  'https://www.disneyplus.com',
        ytmusic: 'https://music.youtube.com'
      };
      serviceData.activity = appMap[command] || command;
    } else if (type === 'text') {
      serviceData.command = [`text: ${command}`];
    }

    const haRes = await fetch(`${HA_CONFIG.BASE_URL}/api/services/${domain}/${service}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${HA_CONFIG.TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(serviceData)
    });

    if (!haRes.ok) {
      const errText = await haRes.text();
      console.error('[HA TV Control Error]:', errText);
      throw new Error(`HA 執行失敗 (${haRes.status}): ${errText}`);
    }

    res.json({ success: true, message: '指令已傳送至電視' });
  } catch (error) {
    console.error('[HA TV Control] 失敗:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`HowardNas Portal 運行中，連接埠 ${PORT}`);
});