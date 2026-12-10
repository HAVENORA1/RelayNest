/**
 * Zero-dependency Public Suffix validation for wildcard provider host allowlists.
 *
 * Implements public-suffix detection for:
 * 1. Single-label TLDs (e.g. `com`, `uk`, `ai`)
 * 2. Multi-label ICANN ccSLDs / gTLD registry suffixes (e.g. `co.uk`, `org.uk`, `com.au`, `co.jp`, `eu.org`, `uk.com`)
 * 3. Structural 2-label ccSLD category pattern (e.g. `<co|com|net|org|edu|gov|ac|...>.<2-letter ccTLD>`)
 * 4. Multi-tenant PaaS / cloud / tunnel suffixes from the PSL Private section
 *    (e.g. `workers.dev`, `pages.dev`, `github.io`, `herokuapp.com`, `appspot.com`,
 *    `run.app`, `s3.amazonaws.com`, `nip.io`, `sslip.io`)
 *
 * Tradeoff note: bundling the full ~350 KB Mozilla Public Suffix List file or adding an
 * external `psl` runtime package was avoided to preserve Cloudflare Workers Free-plan
 * bundle size and startup CPU budgets. Uncommon multi-label private suffixes not listed
 * here would require adding to MULTI_LABEL_PUBLIC_SUFFIXES or integrating full PSL CI checks.
 */

const HOST_LABEL_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/;

const CC_SLD_CATEGORIES = new Set([
  'co',
  'com',
  'net',
  'org',
  'edu',
  'gov',
  'govt',
  'ac',
  'mil',
  'sch',
  'nom',
  'biz',
  'info',
  'name',
  'pro',
  'int',
  'asn',
  'id',
  'or',
  'ne',
  'go',
  'ad',
  'ed',
  'gr',
  'lg',
  'gob',
  'gouv',
  'gv',
  'web',
  'firm',
  'gen',
  'ind',
  'ltd',
  'plc',
  'me',
  're',
  'in',
  'med',
  'mod',
  'nhs',
  'police',
  'parliament',
  'priv',
  'tm',
  'qc',
  'asso',
]);

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  // UK & Crown dependencies
  'co.uk',
  'org.uk',
  'me.uk',
  'net.uk',
  'ac.uk',
  'gov.uk',
  'ltd.uk',
  'plc.uk',
  'sch.uk',
  'nhs.uk',
  'police.uk',
  'mod.uk',
  'parliament.uk',
  'co.je',
  'org.je',
  'co.gg',
  'org.gg',
  'co.im',
  'org.im',
  // Australia, New Zealand, Japan, Korea, India, China, HK, TW, SG, SE Asia
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'asn.au',
  'id.au',
  'co.nz',
  'net.nz',
  'org.nz',
  'govt.nz',
  'ac.nz',
  'geek.nz',
  'gen.nz',
  'maori.nz',
  'school.nz',
  'co.jp',
  'ne.jp',
  'or.jp',
  'ac.jp',
  'ad.jp',
  'ed.jp',
  'go.jp',
  'gr.jp',
  'lg.jp',
  'co.kr',
  'or.kr',
  'ne.kr',
  'go.kr',
  'ac.kr',
  're.kr',
  'co.in',
  'net.in',
  'org.in',
  'gen.in',
  'firm.in',
  'ind.in',
  'ac.in',
  'edu.in',
  'gov.in',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'ac.cn',
  'com.tw',
  'org.tw',
  'net.tw',
  'gov.tw',
  'edu.tw',
  'com.hk',
  'org.hk',
  'net.hk',
  'gov.hk',
  'edu.hk',
  'com.sg',
  'org.sg',
  'net.sg',
  'gov.sg',
  'edu.sg',
  'com.my',
  'org.my',
  'net.my',
  'gov.my',
  'edu.my',
  'co.id',
  'or.id',
  'web.id',
  'go.id',
  'ac.id',
  'sch.id',
  'co.th',
  'or.th',
  'in.th',
  'go.th',
  'ac.th',
  'com.ph',
  'org.ph',
  'net.ph',
  'gov.ph',
  'edu.ph',
  'com.vn',
  'org.vn',
  'net.vn',
  'gov.vn',
  'edu.vn',
  'com.pk',
  'org.pk',
  'net.pk',
  'gov.pk',
  'edu.pk',
  'com.bd',
  'org.bd',
  'net.bd',
  'gov.bd',
  'edu.bd',
  'ac.bd',
  // Americas, Europe, Africa, Middle East
  'com.br',
  'org.br',
  'net.br',
  'gov.br',
  'edu.br',
  'com.mx',
  'org.mx',
  'net.mx',
  'gob.mx',
  'edu.mx',
  'com.ar',
  'org.ar',
  'net.ar',
  'gov.ar',
  'edu.ar',
  'co.za',
  'org.za',
  'net.za',
  'gov.za',
  'ac.za',
  'co.ke',
  'or.ke',
  'go.ke',
  'ac.ke',
  'com.ng',
  'org.ng',
  'gov.ng',
  'edu.ng',
  'com.tr',
  'org.tr',
  'net.tr',
  'gov.tr',
  'edu.tr',
  'biz.tr',
  'info.tr',
  'co.il',
  'org.il',
  'net.il',
  'gov.il',
  'ac.il',
  'com.eg',
  'org.eg',
  'gov.eg',
  'edu.eg',
  'com.sa',
  'org.sa',
  'gov.sa',
  'edu.sa',
  'com.ae',
  'org.ae',
  'net.ae',
  'gov.ae',
  'ac.ae',
  'com.es',
  'nom.es',
  'org.es',
  'gob.es',
  'edu.es',
  'com.pl',
  'net.pl',
  'org.pl',
  'gov.pl',
  'edu.pl',
  'co.hu',
  'org.hu',
  'priv.hu',
  'pp.ru',
  'org.ru',
  'net.ru',
  // Multi-label ICANN/gTLD registry & SLD-like suffixes
  'eu.org',
  'uk.com',
  'us.com',
  'eu.com',
  'cn.com',
  'de.com',
  'jpn.com',
  'gb.com',
  'gb.net',
  'uk.net',
  'se.net',
  'sa.com',
  'za.com',
  'ru.com',
  'br.com',
  'ar.com',
  'uy.com',
  'mex.com',
  'hu.com',
  'kr.com',
  'no.com',
  'qc.com',
  // Multi-tenant cloud / PaaS / DNS / tunnel suffixes (PSL Private section)
  'workers.dev',
  'pages.dev',
  'r2.dev',
  'trycloudflare.com',
  'cfargotunnel.com',
  'github.io',
  'githubusercontent.com',
  'gitlab.io',
  'bitbucket.io',
  'vercel.app',
  'now.sh',
  'netlify.app',
  'herokuapp.com',
  'herokudns.com',
  'appspot.com',
  'run.app',
  'cloudfunctions.net',
  'web.app',
  'firebaseapp.com',
  'cloudfront.net',
  's3.amazonaws.com',
  'compute.amazonaws.com',
  'azurewebsites.net',
  'cloudapp.azure.com',
  'ondigitalocean.app',
  'fly.dev',
  'onrender.com',
  'railway.app',
  'replit.dev',
  'ngrok.io',
  'ngrok-free.app',
  'blogspot.com',
  'wordpress.com',
  'tumblr.com',
  'ddns.net',
  'duckdns.org',
  'nip.io',
  'sslip.io',
  'xip.io',
]);

export function isValidHostnameSyntax(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host || host.length > 253 || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return false;
  }
  const labels = host.split('.');
  return labels.length >= 2 && labels.every((label) => HOST_LABEL_RE.test(label));
}

/**
 * Returns true if the normalized domain is itself a public suffix (e.g. `com`, `co.uk`,
 * `com.au`, `co.jp`, `workers.dev`, `s3.amazonaws.com`), and therefore unsafe as the
 * base of a wildcard allowlist pattern (`*.<domain>`).
 */
export function isPublicSuffixDomain(domain: string): boolean {
  const host = domain.trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  const labels = host.split('.');
  if (labels.length <= 1) return true; // single-label TLD e.g. `com`
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(host)) return true;

  // Regional AWS S3 / compute / execute-api public suffixes
  if (/^(?:s3[.-][a-z0-9-]+|compute(?:-\d+)?|execute-api\.[a-z0-9-]+)\.amazonaws\.com$/.test(host)) {
    return true;
  }

  // Structural 2-label ccTLD registry suffixes like `<category>.<2-letter ccTLD>` (e.g. `co.uk`, `com.br`, `or.kr`)
  if (
    labels.length === 2 &&
    labels[1]!.length === 2 &&
    /^[a-z]{2}$/.test(labels[1]!) &&
    CC_SLD_CATEGORIES.has(labels[0]!)
  ) {
    return true;
  }

  return false;
}

/**
 * Validates one `security.provider_host_allowlist` entry (`example.com` or `*.example.com`).
 * Returns an error message string if invalid, or null if valid.
 */
export function validateAllowlistPattern(rawEntry: unknown): string | null {
  if (typeof rawEntry !== 'string') {
    return 'Each entry in security.provider_host_allowlist must be a valid hostname or *.domain pattern.';
  }
  const trimmed = rawEntry.trim();
  if (!trimmed || trimmed.length > 253 || /[\s/\\:@]/.test(trimmed)) {
    return 'Each entry in security.provider_host_allowlist must be a valid hostname or *.domain pattern.';
  }
  const normalized = trimmed.toLowerCase();
  if (normalized.startsWith('*.')) {
    const base = normalized.slice(2);
    if (!isValidHostnameSyntax(base)) {
      return 'Wildcard allowlist entries must have a valid domain base (e.g. *.example.com).';
    }
    if (isPublicSuffixDomain(base)) {
      return `Wildcard allowlist entry "${normalized}" targets a public or shared suffix and is not permitted.`;
    }
    return null;
  }

  if (normalized.includes('*')) {
    return 'Wildcard "*" is only supported as a single leading "*." prefix.';
  }
  if (!isValidHostnameSyntax(normalized) || isPublicSuffixDomain(normalized)) {
    return `Allowlist entry "${normalized}" must be a fully qualified hostname, not a bare public suffix.`;
  }
  return null;
}
