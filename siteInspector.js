const net = require('net');
const dns = require('dns').promises;
const cheerio = require('cheerio');

function isPrivateOrReservedIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] >= 224) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('fe80')) return true;
  if (lower.startsWith('::ffff:')) {
    return isPrivateOrReservedIp(lower.slice(7));
  }
  return false;
}

function validateWebsiteUrl(rawUrl, allowCleartext = false) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { valid: false, error: 'Website URL is required.' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, error: 'Invalid URL format. Please provide a complete URL such as https://example.com.' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, error: 'Only HTTPS and HTTP website URLs are supported.' };
  }

  if (parsed.protocol === 'http:' && !allowCleartext) {
    return {
      valid: false,
      error: 'HTTPS is required by default. Enable "Allow HTTP (Cleartext)" if you explicitly want to package an HTTP site.',
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return { valid: false, error: 'Localhost and private internal hostnames cannot be packaged.' };
  }

  if (net.isIP(host) && isPrivateOrReservedIp(host)) {
    return { valid: false, error: 'Private or loopback IP addresses are not allowed.' };
  }

  return { valid: true, url: parsed };
}

async function assertPublicHost(hostname) {
  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error('Target IP resolves to a private or restricted network.');
    }
    return;
  }
  const records = await dns.lookup(hostname, { all: true });
  if (!records || records.length === 0) {
    throw new Error(`Could not resolve domain: ${hostname}`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error(`Domain "${hostname}" resolves to a private or restricted IP address.`);
    }
  }
}

async function fetchFaviconDataUrl(iconUrl) {
  try {
    const parsed = new URL(iconUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    await assertPublicHost(parsed.hostname);

    const res = await fetch(parsed.toString(), {
      signal: AbortSignal.timeout(6000),
      headers: { 'User-Agent': 'Web2APKStudio/1.0 (+https://web2apk.local)' },
    });
    if (!res.ok) return null;

    const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/x-icon', 'image/vnd.microsoft.icon'].includes(contentType)) {
      return null;
    }

    const arrayBuf = await res.arrayBuffer();
    if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > 1024 * 1024) return null;

    // Sharp works directly with PNG, JPEG, WebP; ICO may not decode in sharp so skip ICO for data URL
    if (contentType.includes('icon')) return null;

    const b64 = Buffer.from(arrayBuf).toString('base64');
    return `data:${contentType};base64,${b64}`;
  } catch {
    return null;
  }
}

async function inspectWebsite(rawUrl, allowCleartext = true) {
  const check = validateWebsiteUrl(rawUrl, allowCleartext);
  if (!check.valid) {
    throw new Error(check.error);
  }

  const parsed = check.url;
  await assertPublicHost(parsed.hostname);

  const fallbackTitle = parsed.hostname
    .replace(/^www\./i, '')
    .split('.')[0]
    .replace(/^./, (c) => c.toUpperCase());

  try {
    const response = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(10000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });

    const finalUrl = response.url || parsed.toString();
    const contentType = response.headers.get('content-type') || '';

    if (!contentType.includes('text/html')) {
      return {
        reachable: response.ok,
        statusCode: response.status,
        finalUrl,
        title: fallbackTitle,
        themeColor: null,
        faviconDataUrl: null,
      };
    }

    const html = (await response.text()).slice(0, 512 * 1024);
    const $ = cheerio.load(html);

    const rawTitle =
      $('meta[property="og:site_name"]').attr('content') ||
      $('meta[name="application-name"]').attr('content') ||
      $('title').first().text() ||
      fallbackTitle;

    const title = rawTitle.replace(/\s+/g, ' ').trim().slice(0, 40) || fallbackTitle;
    const themeColorRaw = $('meta[name="theme-color"]').attr('content') || '';
    const themeColor = /^#[0-9a-fA-F]{6}$/.test(themeColorRaw.trim()) ? themeColorRaw.trim() : null;

    const iconHref =
      $('link[rel="apple-touch-icon"]').attr('href') ||
      $('link[rel="icon"][sizes*="192"]').attr('href') ||
      $('link[rel="icon"]').attr('href') ||
      $('link[rel="shortcut icon"]').attr('href') ||
      '/favicon.ico';

    let faviconDataUrl = null;
    if (iconHref) {
      const resolvedIcon = new URL(iconHref, finalUrl).toString();
      faviconDataUrl = await fetchFaviconDataUrl(resolvedIcon);
    }

    return {
      reachable: response.ok,
      statusCode: response.status,
      finalUrl,
      title,
      themeColor,
      faviconDataUrl,
    };
  } catch (err) {
    return {
      reachable: false,
      statusCode: 0,
      finalUrl: parsed.toString(),
      title: fallbackTitle,
      themeColor: null,
      faviconDataUrl: null,
      warning: err.message,
    };
  }
}

module.exports = {
  validateWebsiteUrl,
  inspectWebsite,
};
