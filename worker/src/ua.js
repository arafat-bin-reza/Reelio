// Small user-agent parser (no dependency). Client hints from the browser (navigator.userAgentData) win when present.

const BOT_RE = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|embedly|quora link preview|whatsapp|telegrambot|discordbot|headless|phantomjs|puppeteer|playwright|selenium|lighthouse|pingdom|uptime|monitor|curl\/|wget\/|python-requests|httpclient|okhttp|go-http-client|axios\//i;

const BROWSERS = [
  ['Edge', /Edg(?:e|A|iOS)?\/([\d.]+)/],
  ['Opera', /(?:OPR|Opera)\/([\d.]+)/],
  ['Samsung Internet', /SamsungBrowser\/([\d.]+)/],
  ['Yandex', /YaBrowser\/([\d.]+)/],
  ['Vivaldi', /Vivaldi\/([\d.]+)/],
  ['Firefox', /(?:Firefox|FxiOS)\/([\d.]+)/],
  ['Chrome', /(?:Chrome|CriOS)\/([\d.]+)/],
  ['Safari', /Version\/([\d.]+).*Safari/],
];

function parseOs(ua) {
  let m;
  if ((m = /Windows NT ([\d.]+)/.exec(ua))) {
    const map = { '10.0': '10', '6.3': '8.1', '6.2': '8', '6.1': '7' };
    return ['Windows', map[m[1]] || m[1]];
  }
  if ((m = /(?:iPhone|CPU) OS ([\d_]+)/.exec(ua))) return [/iPad/.test(ua) ? 'iPadOS' : 'iOS', m[1].replace(/_/g, '.')];
  if ((m = /Android ([\d.]+)/.exec(ua))) return ['Android', m[1]];
  if ((m = /Mac OS X ([\d_.]+)/.exec(ua))) return ['macOS', m[1].replace(/_/g, '.')];
  if (/CrOS/.test(ua)) return ['ChromeOS', ''];
  if (/Linux/.test(ua)) return ['Linux', ''];
  return ['Other', ''];
}

/**
 * @param {string} ua User-Agent header
 * @param {object|null} hints navigator.userAgentData.getHighEntropyValues() result from the client
 * @param {object} extra { webdriver, touch }
 */
export function parseUserAgent(ua = '', hints = null, extra = {}) {
  ua = String(ua || '');
  const isBot = BOT_RE.test(ua) || !!extra.webdriver || !ua;

  let browser = 'Other';
  let browserVersion = '';
  for (const [name, re] of BROWSERS) {
    const m = re.exec(ua);
    if (m) {
      browser = name;
      browserVersion = m[1];
      break;
    }
  }
  let [os, osVersion] = parseOs(ua);

  let deviceType = 'desktop';
  if (/SmartTV|SMART-TV|HbbTV|AppleTV|GoogleTV|CrKey|Tizen.+TV|Web0S/i.test(ua)) deviceType = 'tv';
  else if (/iPad|Tablet|PlayBook|Silk|Kindle/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) deviceType = 'tablet';
  else if (/Mobi|iPhone|iPod|Android.+Mobile|Windows Phone/i.test(ua)) deviceType = 'mobile';
  // iPadOS 13+ reports a Mac user agent; touch support gives it away.
  if (os === 'macOS' && extra.touch) {
    deviceType = 'tablet';
    os = 'iPadOS';
  }

  let model = /Android [\d.]+; (?:[a-z]{2}-[a-z]{2}; )?([^;)]+?)(?: Build|\))/i.exec(ua)?.[1] || '';
  if (/^(K|wv)$/i.test(model)) model = ''; // reduced UA placeholders
  if (/iPhone/.test(ua)) model = 'iPhone';
  else if (/iPad/.test(ua) || os === 'iPadOS') model = 'iPad';

  if (hints && typeof hints === 'object') {
    if (hints.model) model = String(hints.model).slice(0, 60);
    if (hints.mobile === true && deviceType === 'desktop') deviceType = 'mobile';
    if (hints.platform) {
      const platform = String(hints.platform);
      const ver = String(hints.platformVersion || '');
      if (platform === 'Windows') {
        os = 'Windows';
        const major = Number(ver.split('.')[0]);
        osVersion = major >= 13 ? '11' : major > 0 ? '10' : osVersion;
      } else if (platform === 'macOS' || platform === 'Android' || platform === 'Chrome OS' || platform === 'Linux') {
        os = platform === 'Chrome OS' ? 'ChromeOS' : platform;
        if (ver) osVersion = ver;
      }
    }
    if (Array.isArray(hints.fullVersionList)) {
      const preferred = hints.fullVersionList.find((b) => /Edge|Opera|Chrome|Brave|Yandex|Vivaldi|Samsung/i.test(b.brand) && !/Chromium/i.test(b.brand));
      if (preferred) {
        browser = preferred.brand.replace(/^Google /, '').replace(/^Microsoft /, '');
        browserVersion = preferred.version;
      }
    }
  }

  return {
    browser,
    browserVersion: browserVersion.split('.').slice(0, 2).join('.'),
    os,
    osVersion,
    deviceType: isBot ? 'bot' : deviceType,
    deviceModel: model.trim().slice(0, 60),
    isBot,
  };
}

/** IPv4 → a.b.c.0/24, IPv6 → first three groups ::/48. */
export function ipPrefix(ip) {
  if (!ip) return '';
  if (ip.includes('.') && !ip.includes(':')) {
    const parts = ip.split('.');
    return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.0/24` : '';
  }
  const [head] = ip.split('::');
  const groups = head.split(':').filter(Boolean);
  while (groups.length < 3) groups.push('0');
  return `${groups.slice(0, 3).join(':')}::/48`;
}
