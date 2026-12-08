// Pure security, approval-policy, stdio environment, and SSRF helpers for external MCP servers.
import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const SAFE_STDIO_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM',
  'TMPDIR', 'TEMP', 'TMP',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'SystemRoot', 'COMSPEC', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'PROGRAMDATA',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
];

export const DEFAULT_BLOCKED_STDIO_ENV_PATTERN = /^BEEFTV_AGENT_/i;

export const MCP_APPROVAL_POLICIES = new Set(['ask_writes', 'ask_all', 'trust']);

export function normalizeMcpApprovalPolicy(policy) {
  const raw = String(policy || '').trim().toLowerCase();
  return MCP_APPROVAL_POLICIES.has(raw) ? raw : 'ask_writes';
}

export function normalizeReadOnlyTools(readOnlyTools) {
  if (!Array.isArray(readOnlyTools)) return [];
  const seen = new Set();
  for (const raw of readOnlyTools) {
    const name = String(raw || '').trim();
    if (name) seen.add(name);
  }
  return [...seen].sort();
}

export function mcpToolRequiresApproval(toolName, toolAnnotations, approvalPolicy, readOnlyTools = []) {
  const policy = normalizeMcpApprovalPolicy(approvalPolicy);
  if (policy === 'trust') return false;
  if (policy === 'ask_all') return true;
  // Default 'ask_writes': fail-closed unless the owner explicitly allowlisted exact toolName
  // in readOnlyTools AND the server did not flag destructiveHint === true.
  // Untrusted server-supplied annotations.readOnlyHint alone NEVER bypasses approval.
  const name = String(toolName || '').trim();
  if (!name || toolAnnotations?.destructiveHint === true) return true;
  const allowlist = readOnlyTools instanceof Set ? readOnlyTools : new Set(normalizeReadOnlyTools(readOnlyTools));
  return !allowlist.has(name);
}

function appendFallbackDirsToPath(currentPath, dirs, platform = process.platform) {
  const isWin = platform === 'win32';
  const delim = isWin ? ';' : ':';
  const existing = typeof currentPath === 'string' ? currentPath : '';
  const parts = existing ? existing.split(delim).filter(Boolean) : [];
  const normalizeDir = (dir) => {
    const cleaned = String(dir || '').trim().replace(/[\\/]+$/, '');
    return isWin ? cleaned.toLowerCase() : cleaned;
  };
  const seen = new Set(parts.map(normalizeDir).filter(Boolean));
  const nextParts = [...parts];
  for (const rawDir of dirs) {
    const dir = String(rawDir || '').trim();
    const norm = normalizeDir(dir);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    nextParts.push(dir);
  }
  return nextParts.join(delim);
}

export function buildSafeStdioEnv(userEnv = {}, baseEnv = process.env, {
  blockedEnvPattern = DEFAULT_BLOCKED_STDIO_ENV_PATTERN,
  execPath = process.execPath,
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  const env = {};
  for (const key of SAFE_STDIO_ENV_KEYS) {
    if (typeof baseEnv[key] === 'string' && baseEnv[key].length > 0) {
      env[key] = baseEnv[key];
    }
  }
  for (const [k, v] of Object.entries(userEnv || {})) {
    const key = String(k || '').trim();
    if (!key || (blockedEnvPattern && blockedEnvPattern.test(key))) continue;
    env[key] = String(v ?? '');
  }
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const execDir = execPath ? pathMod.dirname(String(execPath)) : '';
  const fallbackDirs = [];
  if (execDir && execDir !== '.') fallbackDirs.push(execDir);
  if (isWin) {
    const profileDir = env.USERPROFILE || baseEnv.USERPROFILE || homeDir;
    if (profileDir) fallbackDirs.push(path.win32.join(profileDir, '.local', 'bin'));
    const localAppData = env.LOCALAPPDATA || baseEnv.LOCALAPPDATA;
    if (localAppData) fallbackDirs.push(path.win32.join(localAppData, 'Programs', 'uv'));
  } else {
    const resolvedHome = env.HOME || baseEnv.HOME || homeDir;
    if (resolvedHome) fallbackDirs.push(path.posix.join(resolvedHome, '.local', 'bin'));
    fallbackDirs.push('/opt/homebrew/bin', '/usr/local/bin');
  }
  const nextPath = appendFallbackDirsToPath(env.PATH, fallbackDirs, platform);
  if (nextPath) {
    env.PATH = nextPath;
  }
  return env;
}

function allowPrivateUpstreams() {
  const raw = String(process.env.CANVAS_ALLOW_PRIVATE_UPSTREAMS || '').trim().toLowerCase();
  return !['0', 'false', 'no'].includes(raw);
}

function isAllowedPrivateHost(host) {
  const normalized = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!normalized) return false;
  return String(process.env.CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS || '')
    .split(',')
    .map((item) => item.trim().toLowerCase().replace(/\.$/, ''))
    .filter(Boolean)
    .includes(normalized);
}

function ipv4Parts(ip) {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

// Handles IPv4 literals as well as IPv4-mapped IPv6 in both dotted-quad
// (::ffff:169.254.169.254) and Node URL-canonicalized hex (::ffff:a9fe:a9fe,
// 0:0:0:0:0:ffff:a9fe:a9fe) forms.
function extractIPv4Parts(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  const direct = ipv4Parts(ip);
  if (direct) return direct;
  const mappedPrefix = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)(.+)$/i.exec(ip);
  if (!mappedPrefix) return null;
  const tail = mappedPrefix[1];
  const tailV4 = ipv4Parts(tail);
  if (tailV4) return tailV4;
  const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
  if (!hexPair) return null;
  const hi = parseInt(hexPair[1], 16);
  const lo = parseInt(hexPair[2], 16);
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isBlockedLinkLocalOrSpecialIP(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  const v4 = extractIPv4Parts(ip);
  if (v4) {
    const [a, b] = v4;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a >= 224) return true;
    return false;
  }
  if (ip === '::' || /^(?:0{1,4}:){7}0{1,4}$/.test(ip)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true;
  if (ip.startsWith('ff')) return true;
  return false;
}

function isPrivateOrLoopbackIP(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  const v4 = extractIPv4Parts(ip);
  if (v4) {
    const [a, b] = v4;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ip === '::1' || /^(?:0{1,4}:){7}0{0,3}1$/.test(ip)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(ip)) return true;
  return false;
}

export async function assertSafeMcpHttpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    throw new Error('MCP 服务地址无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('MCP 地址只支持 http/https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('MCP 地址不允许内嵌认证信息');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  const allowPrivate = allowPrivateUpstreams() || isAllowedPrivateHost(hostname);
  if (parsed.protocol === 'http:' && !allowPrivate) {
    throw new Error('当前环境禁止访问非 HTTPS 外部 MCP 地址');
  }
  if (!allowPrivate && (hostname === 'localhost' || hostname.endsWith('.localhost'))) {
    throw new Error('当前环境禁止访问本机 MCP 地址');
  }
  const ipKind = net.isIP(hostname);
  const ips = ipKind > 0
    ? [hostname]
    : (await dns.lookup(hostname, { all: true })).map((entry) => entry.address);
  if (ips.length === 0) {
    throw new Error('无法解析 MCP 服务域名');
  }
  for (const ip of ips) {
    if (isBlockedLinkLocalOrSpecialIP(ip)) {
      throw new Error('不允许访问链路本地、未指定或组播地址');
    }
    if (!allowPrivate && isPrivateOrLoopbackIP(ip)) {
      throw new Error('当前环境禁止访问本机或内网 MCP 地址');
    }
  }
  return parsed;
}

export function createSafeMcpFetch(baseFetch = globalThis.fetch) {
  return async (input, init = {}) => {
    const targetUrl = typeof input === 'string' || input instanceof URL ? String(input) : String(input?.url || '');
    await assertSafeMcpHttpUrl(targetUrl);
    return baseFetch(input, { ...init, redirect: 'error' });
  };
}
