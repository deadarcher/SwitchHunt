/**
 * ============================================================================
 *  SHARED ENGINE FILE - DO NOT UPDATE ONE COPY WITHOUT THE OTHERS
 * ============================================================================
 *  This file exists BYTE-IDENTICAL in more than one repo:
 *
 *    1. deadarcher/SwitchHunt      src/lib/installerDetect.ts   (public, the tool)
 *    2. deadarcher/rff-marketing   src/lib/installerDetect.ts   (hosted at getrff.com/switchhunt)
 *    3. deadarcher/RFF (private)   platform/src/RFF.Web/src/lib/installerDetect.ts
 *                 (the deploy wizard's SwitchHunt panel; docs/design/msi-property-hints-in-wizard.md)
 *
 *  A fix applied to one copy and not the others is not theoretical. Measured 2026-07-29:
 *    - the SwitchHunt catalog drifted 8 entries in 11 days, nothing detected it
 *    - an MSI-truncation fix had to be hand-ported into two implementations an hour apart
 *    - installerDetect.ts and burn.ts were BOTH already out of sync, in OPPOSITE
 *      directions, within an hour of a deliberate sync
 *
 *  Before committing a change here: apply it to every copy, then run
 *  `node scripts/check-lib-parity.mjs` (present in both repos). CI fails on divergence.
 * ============================================================================
 */
/**
 * Client-side Windows-installer identifier.
 *
 * Runs ENTIRELY in the browser: the page reads the chosen file into an ArrayBuffer and
 * hands the raw bytes here - nothing is ever uploaded. Given those bytes, this sniffs the
 * installer ENGINE by signature (MSI / Inno / NSIS / WiX Burn / InstallShield / SFX) and
 * returns the canonical command set for that engine.
 *
 * Static identification only - it NEVER executes the installer. For the deterministic
 * engines (MSI / Inno / WiX Burn) the switches are the engine's documented flags and are
 * effectively always correct - and they're engine built-ins, so we can hand back the FULL
 * operation matrix (install / repair / uninstall / layout), not just the silent-install pair.
 * For NSIS / InstallShield / SFX it's best-effort with caveats, because those leave silent
 * support partly up to the author. Unknown/packed EXEs fall through to a "here's how to find
 * it manually" result.
 */
import { analyzeMsi, readSummaryStrings, windowsInstallerKind, type MsiAnalysis } from './msi';

export type InstallerEngine =
  | 'msi'
  | 'msp'
  | 'mst'
  | 'inno'
  | 'nsis'
  | 'wix-burn'
  | 'installshield'
  | 'advanced-installer'
  | 'installaware'
  | 'installbuilder'
  | 'wise'
  | 'msix'
  | 'squirrel'
  | 'dotnet'
  | 'sfx-7z'
  | 'sfx-winrar'
  | 'unknown-exe'
  | 'not-installer';

/** One operation (install / repair / uninstall / extract) and its command line. */
export interface InstallerCommand {
  /** Short operation label, e.g. "Install (silent)", "Repair", "Uninstall". */
  label: string;
  /** The command line for that operation. */
  cmd: string;
}

export interface DetectionResult {
  engine: InstallerEngine;
  /** Human-friendly engine name for the heading. */
  label: string;
  /**
   * Ordered operation matrix for this engine, in admin-logical order
   * (install → repair → uninstall → extract/layout). For deterministic engines these are
   * engine built-ins so the full set is shown; for the fuzzier engines it may be just install
   * (+ uninstall). Empty when nothing can be determined statically (packed/custom EXE).
   */
  commands: InstallerCommand[];
  /** Modifier flags that apply across the operations above (UI level, restart, logging, target). */
  modifiers?: string;
  confidence: 'high' | 'medium' | 'low' | 'none';
  /**
   * ENGINE-LEVEL FAILURE MODE - rendered as a callout above the notes, not buried in them.
   * Reserved for "your correct-looking command will still fail, and here is why" traps that are a
   * property of the ENGINE rather than of one app. The catalog can only warn about apps it lists;
   * this reaches every installer built with the engine, which is most of them.
   */
  warning?: string;
  /** Caveats / how-to notes rendered under the result. */
  notes?: string;
  /** Best-effort metadata pulled from the PE version resource (may be undefined). */
  product?: string;
  version?: string;
  company?: string;
  fileName?: string;
  /** Authoring-tool version read from the binary, e.g. "Advanced Installer 21.8.2". */
  engineVersion?: string;
  /** Custom public property NAMES harvested from the binary (Advanced Installer) - names only. */
  customProperties?: string[];
  /** Deep MSI analysis (property matrix + uninstall-replay), present only for MSI packages. */
  msi?: MsiAnalysis;
  /** 32-bit / 64-bit, from the file itself where the format decides it (see describeArchitecture). */
  arch?: ArchInfo;
}

export interface ArchInfo {
  /** What the package puts on the machine, as far as the file can tell. */
  value: 'x64' | 'x86' | 'arm64' | 'unknown';
  /**
   * 'certain' = the file format decides it (an x64 MSI or a 64-bit setup program cannot run on 32-bit
   * Windows). 'likely' = a strong hint only (the file or product name says x64). 'unknown' = the file
   * doesn't say: most setup engines are 32-bit programs whatever they install.
   */
  certainty: 'certain' | 'likely' | 'unknown';
  /** One line for the UI. */
  text: string;
}

/** The PE COFF Machine field: 0x14c x86, 0x8664 x64, 0xaa64 ARM64. Null when not a readable PE. */
function peMachine(bytes: Uint8Array): number | null {
  try {
    if (bytes.length < 0x40 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return null; // MZ
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const pe = dv.getUint32(0x3c, true);
    if (pe <= 0 || pe + 6 > bytes.length || dv.getUint32(pe, true) !== 0x00004550) return null; // "PE\0\0"
    return dv.getUint16(pe + 4, true);
  } catch { return null; }
}

/** What a name says, if anything. 64 is checked first: "x86_64" contains "x86". */
function archFromName(...names: (string | undefined)[]): 'x64' | 'x86' | 'arm64' | null {
  const s = names.filter(Boolean).join(' ');
  if (/arm64|aarch64/i.test(s)) return 'arm64';
  if (/x64|x86[-_]64|amd64|win64|64[-_ ]?bit/i.test(s)) return 'x64';
  if (/x86|win32|i[3-6]86|32[-_ ]?bit/i.test(s)) return 'x86';
  return null;
}

const ARCH_WORD: Record<'x64' | 'x86' | 'arm64', string> = { x64: '64-bit (x64)', x86: '32-bit (x86)', arm64: 'ARM64' };

/**
 * 32-bit or 64-bit, said as precisely as the file allows (Brian, 2026-09-29: a 32-bit Zoom MSI went out
 * as "latest" and nothing on the page said so). Rules:
 *  - MSI: the Summary Information platform decides it. x64/Arm64 = certain. Intel with files of its own
 *    = certain 32-bit. Intel with NO files is a wrapper around a setup program (Microsoft's Edge
 *    enterprise MSIs are stamped Intel even in the X64 download), so only a name hint can say more.
 *  - EXE: a 64-bit setup program only runs on 64-bit Windows, so x64/ARM64 = certain. A 32-bit one says
 *    nothing: Inno, NSIS, Burn and InstallShield stubs are 32-bit even when they install a 64-bit app.
 */
export function describeArchitecture(r: DetectionResult, bytes: Uint8Array): ArchInfo {
  const hint = archFromName(r.fileName, r.product);
  const fromHint = (lead: string): ArchInfo => hint
    ? { value: hint, certainty: 'likely', text: `${ARCH_WORD[hint]}, likely: ${lead}, and the name says ${hint}.` }
    : { value: 'unknown', certainty: 'unknown', text: `Unknown: ${lead}. Install it once and see whether it lands in Program Files or Program Files (x86).` };

  if (r.engine === 'msi' && r.msi) {
    const p = (r.msi.platform ?? '').toLowerCase();
    if (p === 'x64' || p === 'intel64' || p === 'amd64') return { value: 'x64', certainty: 'certain', text: '64-bit (x64) MSI package. It will not install on 32-bit Windows.' };
    if (p === 'arm64') return { value: 'arm64', certainty: 'certain', text: 'ARM64 MSI package.' };
    if (p === 'intel' || p === '') {
      if ((r.msi.fileCount ?? 0) > 0) return { value: 'x86', certainty: 'certain', text: '32-bit (x86) MSI package: it installs into Program Files (x86).' };
      return fromHint('a 32-bit MSI that installs no files itself; it wraps a setup program, which may install a 64-bit app');
    }
    return fromHint(`the MSI platform is "${r.msi.platform ?? 'unreadable'}"`);
  }
  const m = peMachine(bytes);
  if (m === 0x8664) return { value: 'x64', certainty: 'certain', text: '64-bit (x64) setup program. It only runs on 64-bit Windows.' };
  if (m === 0xaa64) return { value: 'arm64', certainty: 'certain', text: 'ARM64 setup program.' };
  const stub = ['inno', 'nsis', 'wix-burn', 'installshield', 'advanced-installer'].includes(r.engine);
  if (m === 0x14c) return fromHint(stub
    ? `the setup program is 32-bit, and ${r.label} setup programs are 32-bit even when the app they install is 64-bit`
    : 'the setup program is 32-bit, which says nothing certain about the app it installs');
  return fromHint("the file doesn't record an architecture");
}

// ── credential-shaped parameter names ────────────────────────────────────────
/**
 * Flag parameters whose NAME says they carry a secret (license key, password, activation code).
 *
 * This is deliberately a NOTE, not a feature. SwitchHunt is a static analyzer that never runs
 * anything, never uploads, never stores - so it has no business holding a secret, and any tool
 * that offered to "remember your license key" in browser storage would be worse than a text file.
 * What it CAN honestly do is point out that a value passed on the command line is visible in the
 * process list and routinely captured by inventory/EDR/RMM job history, which is the part people
 * miss.
 *
 * MSI already has an author-declared signal for this (MsiHiddenProperties -> tier 'sensitive'),
 * but most installers never declare it, and non-MSI engines have nothing at all. Hence the name
 * heuristic as a backstop.
 */
const SECRET_PARAM_RE =
  /(PASSWORD|PASSPHRASE|PWD|SECRET|APIKEY|API_KEY|AUTHKEY|AUTHTOKEN|TOKEN|CREDENTIAL|PRIVATEKEY|SERIALNUM|SERIALNO|SERIALKEY|PIDKEY|CDKEY|PRODUCTKEY|PRODKEY|LICEN[CS]EKEY|LICEN[CS]ECODE|REGCODE|UNLOCKCODE|ACTIVATIONCODE|ACTIVATIONKEY)/i;

/**
 * Names that LOOK credential-shaped but are booleans, paths or endpoints - LICENSEACCEPTED,
 * TOKENPATH, AUTHSERVER. Flagging those trains people to ignore the warning, which is worse than
 * not showing it.
 */
const NOT_SECRET_PARAM_RE =
  /(ACCEPT|AGREE|EULA|PATH|FILE|FOLDER|_?DIR\b|URL|SERVER|HOST|PORT|ENABLE|DISABLE|SHOW|HIDE|COUNT|TYPE|MODE|EXPIR|CHECK|VALIDAT)/i;

/** True when a parameter name looks like it carries a secret value. */
export function looksLikeSecretParam(name: string): boolean {
  if (!name) return false;
  return SECRET_PARAM_RE.test(name) && !NOT_SECRET_PARAM_RE.test(name);
}

// ── byte helpers ─────────────────────────────────────────────────────────────
const ascii = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/** Naive byte search with a first-byte fast-skip. Returns the index or -1. */
function indexOfBytes(hay: Uint8Array, needle: number[], from = 0): number {
  if (needle.length === 0) return -1;
  const first = needle[0];
  const last = hay.length - needle.length;
  for (let i = from; i <= last; i++) {
    if (hay[i] !== first) continue;
    let ok = true;
    for (let j = 1; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) { ok = false; break; }
    }
    if (ok) return i;
  }
  return -1;
}

const has = (hay: Uint8Array, sig: number[]): boolean => indexOfBytes(hay, sig) !== -1;

function startsWith(hay: Uint8Array, sig: number[]): boolean {
  if (hay.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (hay[i] !== sig[i]) return false;
  return true;
}

/**
 * Walk the PE section table (first ~1 KB) for an exact section name. The precise way to spot a
 * WiX Burn stub - Burn marks itself with a literal `.wixburn` SECTION, so this can't false-positive
 * on payload bytes and costs nothing even on a 300+ MB bundle (vs scanning megabytes for a loose
 * ASCII match). Malformed PE → false, and the caller falls back to the byte scan.
 */
function peHasSection(bytes: Uint8Array, name: string): boolean {
  try {
    if (bytes.length < 0x40 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return false; // MZ
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const pe = dv.getUint32(0x3c, true);
    if (pe <= 0 || pe + 24 > bytes.length || dv.getUint32(pe, true) !== 0x00004550) return false; // "PE\0\0"
    const nsec = dv.getUint16(pe + 6, true);
    const optSize = dv.getUint16(pe + 20, true);
    const base = pe + 24 + optSize;
    for (let i = 0; i < Math.min(nsec, 96); i++) {
      const off = base + i * 40;
      if (off + 8 > bytes.length) return false;
      let s = '';
      for (let j = 0; j < 8; j++) { const b = bytes[off + j]; if (b === 0) break; s += String.fromCharCode(b); }
      if (s === name) return true;
    }
  } catch { /* malformed PE - fall through to the byte scan */ }
  return false;
}

/** UTF-16LE byte pattern for an ASCII string - used to find version-info keys. */
function utf16(s: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) { out.push(s.charCodeAt(i) & 0xff, 0x00); }
  return out;
}

/**
 * Best-effort VS_VERSIONINFO String reader: locate a UTF-16LE key (ProductName /
 * ProductVersion / CompanyName), skip its terminator + 4-byte padding, and read the
 * UTF-16LE value until NUL. Heuristic (not a full PE resource-tree walk) but reliable
 * enough for a display hint; returns undefined on anything unexpected.
 */
function readVersionString(bytes: Uint8Array, key: string): string | undefined {
  let pos = indexOfBytes(bytes, utf16(key));
  if (pos < 0) return undefined;
  pos += utf16(key).length;
  if (bytes[pos] === 0x00 && bytes[pos + 1] === 0x00) pos += 2; // key's NUL terminator
  while (pos % 4 !== 0) pos++;                                   // VS_VERSIONINFO 4-byte align
  const chars: number[] = [];
  for (let i = pos; i < bytes.length - 1 && chars.length < 256; i += 2) {
    const code = bytes[i] | (bytes[i + 1] << 8);
    if (code === 0) break;
    chars.push(code);
  }
  const val = String.fromCharCode(...chars).trim();
  return val.length ? val : undefined;
}

/**
 * Locate the VS_VERSIONINFO blob via a real PE resource-tree walk (DOS → PE → sections → .rsrc →
 * RT_VERSION → first id → first language → data leaf). Scoping the key-search to this small blob is
 * what makes the metadata reliable: a bare whole-file scan for "ProductName" can lock onto a match
 * inside a 100+ MB compressed payload and decode garbage. Returns null on any malformed/oversized PE.
 */
function findVersionResource(b: Uint8Array): Uint8Array | null {
  if (b.length < 0x40 || b[0] !== 0x4d || b[1] !== 0x5a) return null; // MZ
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const peOff = dv.getUint32(0x3c, true);
  if (peOff + 24 > b.length || dv.getUint32(peOff, true) !== 0x00004550) return null; // 'PE\0\0'
  const numSections = dv.getUint16(peOff + 6, true);
  const optSize = dv.getUint16(peOff + 20, true);
  const secStart = peOff + 24 + optSize;

  let rsrcVA = 0, rsrcPtr = 0;
  for (let i = 0; i < numSections; i++) {
    const so = secStart + i * 40;
    if (so + 40 > b.length) break;
    let name = '';
    for (let k = 0; k < 8 && b[so + k]; k++) name += String.fromCharCode(b[so + k]);
    if (name === '.rsrc') { rsrcVA = dv.getUint32(so + 12, true); rsrcPtr = dv.getUint32(so + 20, true); break; }
  }
  if (!rsrcPtr) return null;

  // Resource-directory entry lookup: offsets are relative to the start of the .rsrc section.
  const entry = (dirOff: number, matchId: number | null): { off: number; isDir: boolean } | null => {
    if (dirOff + 16 > b.length) return null;
    const n = dv.getUint16(dirOff + 12, true) + dv.getUint16(dirOff + 14, true);
    for (let i = 0; i < n; i++) {
      const eo = dirOff + 16 + i * 8;
      if (eo + 8 > b.length) break;
      const nameField = dv.getUint32(eo, true);
      const offField = dv.getUint32(eo + 4, true);
      const id = (nameField & 0x80000000) ? -1 : nameField >>> 0;
      if (matchId === null || id === matchId) {
        return { off: rsrcPtr + (offField & 0x7fffffff), isDir: (offField & 0x80000000) !== 0 };
      }
    }
    return null;
  };

  const lvl1 = entry(rsrcPtr, 16);          // RT_VERSION
  if (!lvl1?.isDir) return null;
  const lvl2 = entry(lvl1.off, null);       // first version resource id
  if (!lvl2?.isDir) return null;
  const lvl3 = entry(lvl2.off, null);       // first language → data leaf
  if (!lvl3 || lvl3.isDir || lvl3.off + 16 > b.length) return null;

  const dataOff = rsrcPtr + (dv.getUint32(lvl3.off, true) - rsrcVA); // RVA → file offset within .rsrc
  const dataSize = dv.getUint32(lvl3.off + 4, true);
  if (dataSize <= 0 || dataSize > (1 << 20) || dataOff < 0 || dataOff + dataSize > b.length) return null;
  return b.subarray(dataOff, dataOff + dataSize);
}

// ── signatures ───────────────────────────────────────────────────────────────
const SIG = {
  cfb:           [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], // OLE compound (MSI/MSP/MST)
  mz:            [0x4d, 0x5a],                                     // PE / EXE
  sevenZip:      [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c],             // 7z archive
  rar:           ascii('Rar!'),                                   // WinRAR archive
  nsis:          ascii('NullsoftInst'),                           // NSIS first-header
  inno:          ascii('Inno Setup'),
  innoData:      ascii('Inno Setup Setup Data'),
  wixBurn:       ascii('.wixburn'),                               // PE section name
  installShield: ascii('InstallShield'),
  advInstaller:  ascii('Advanced Installer'),                     // Advanced Installer bootstrapper marker
  installAware:  ascii('InstallAware'),
  installBuilder: ascii('InstallBuilder'),                        // BitRock / VMware InstallBuilder
  wise:          ascii('WiseMain'),                               // Wise Installation System stub
  zip:           [0x50, 0x4b, 0x03, 0x04],                        // ZIP local header (MSIX/AppX containers)
  appxManifest:  ascii('AppxManifest.xml'),
  appxBundle:    ascii('AppxBundleManifest.xml'),
  squirrel:      ascii('Squirrel'),                               // Squirrel.Windows
  corExeMain:    ascii('_CorExeMain'),                            // .NET PE entry stub
  sfxConfig:     ascii(';!@Install@!UTF-8!'),                     // 7z SFX RunProgram config
};

// Advanced Installer bootstrapper command-line switches (per their EXE-setup docs), in display
// order. The reader below reports which of these THIS specific build actually contains.
const AI_SWITCHES: Array<{ flag: string; label: string }> = [
  { flag: '/exenoui',       label: '/exenoui (no UI)' },
  { flag: '/exebasicui',    label: '/exebasicui (progress only)' },
  { flag: '/exefullui',     label: '/exefullui (full UI)' },
  { flag: '/exelog',        label: '/exelog "path" (bootstrapper log)' },
  { flag: '/exelang',       label: '/exelang <LCID>' },
  { flag: '/exenoupdates',  label: '/exenoupdates (skip update check)' },
  { flag: '/noprereqs',     label: '/noprereqs (skip prerequisites)' },
  { flag: '/prereqs',       label: '/prereqs <list>' },
  { flag: '/extract',       label: '/extract "dir" (unpack the MSI)' },
  { flag: '/listlangs',     label: '/listlangs' },
  { flag: '/aespassword',   label: '/aespassword <pwd>' },
  { flag: '/newinst',       label: '/newinst (new instance)' },
  { flag: '/upgrdinst',     label: '/upgrdinst <code>' },
  { flag: '/selinst',       label: '/selinst <code>' },
  { flag: '/proxyusername', label: '/proxyusername <user>' },
  { flag: '/proxypassword', label: '/proxypassword <pwd>' },
];

// MSI / Advanced-Installer internal properties to exclude when harvesting custom switch names.
const AI_PROP_DENY = new Set([
  'ALL', 'ALLUSERS', 'INSTALLLEVEL', 'INSTALLDIR', 'INSTALLLOCATION', 'APPDIR', 'SHORTCUTDIR',
  'RUNAPPLICATION', 'VIEWREADME', 'PROMPTROLLBACKCOST', 'OLDPRODUCTS', 'SETUPEXEDIR', 'SOURCEDIR',
  'REINSTALL', 'REINSTALLMODE', 'REMOVE', 'REBOOT', 'ROOTDRIVE', 'TARGETDIR', 'COMBOBOX_1_PROP',
  'NEWPRODUCTFOUND', 'NEWERVERSIONDETECTED', 'OLDERVERSIONBEENINSTALLED', 'UPGRADEABLE',
  // generic log/UI/mode tokens that look property-shaped but aren't install switches
  'ERR', 'INFO', 'WARN', 'ERROR', 'DEBUG', 'TRACE', 'NONE', 'NULL', 'TRUE', 'FALSE',
  'YES', 'NO', 'OK', 'CANCEL', 'ABORT', 'RETRY', 'IGNORE', 'TYPICAL', 'COMPLETE', 'CUSTOM',
]);
// A harvested token is a plausible custom public property: ALL-CAPS, not an AI/MSI/ARP internal.
function isCustomProp(n: string): boolean {
  return /^[A-Z][A-Z0-9_]{2,}$/.test(n)
    && !/^(AI_|PERSISTENT_|ORIG_|ARP|WIX_|MSI|SET_|CTRL)/.test(n)
    && !AI_PROP_DENY.has(n);
}

/**
 * Read the EXACT Advanced Installer build from the binary's strings: its version, which bootstrapper
 * switches it exposes, AND the custom public-property NAMES (the package's real install switches).
 * Even though the MSI itself is compressed, the property names leak into the bootstrapper's string
 * data as MSI Formatted refs `[PROP]` (clean `[ ]` delimiters) and AI's `<PROP>_Set`/`_SetDefault`
 * custom-action names. We harvest both (ASCII + UTF-16LE), filter AI/MSI internals, and dedupe.
 * Bounded to the front of the file - PE code/resources live there; the appended payload doesn't.
 */
function readAdvancedInstaller(bytes: Uint8Array): { version?: string; switches: string[]; customProperties: string[] } {
  const cap = Math.min(bytes.length, 48 << 20);
  let narrow = '', wide = '';
  try { narrow = new TextDecoder('windows-1252').decode(bytes.subarray(0, cap)); } catch { /* ignore */ }
  try { wide = new TextDecoder('utf-16le').decode(bytes.subarray(0, cap)); } catch { /* ignore */ }

  const version = narrow.match(/Advanced Installer\s+([\d][\d.]*)/)?.[1];
  const switches = AI_SWITCHES.filter((s) => wide.includes(s.flag) || narrow.includes(s.flag)).map((s) => s.flag);

  const props = new Set<string>();
  const harvest = (text: string): void => {
    for (const m of text.matchAll(/\[([A-Z][A-Z0-9_]{2,})\]/g)) if (isCustomProp(m[1])) props.add(m[1]);      // [PROP] Formatted refs
    for (const m of text.matchAll(/\b([A-Z][A-Z0-9_]{2,}?)_Set(?:Default)?(?:_\d+)?\b/g)) if (isCustomProp(m[1])) props.add(m[1]); // AI _Set/_SetDefault CAs
  };
  harvest(wide);
  harvest(narrow);

  return { version, switches, customProperties: [...props].sort() };
}

// ── best-effort switch harvest (opt-in, for custom/unrecognized installers) ──
// Known silent-install flag tokens to look for verbatim (boundary-checked, so binary garbage
// doesn't produce false hits). Longer, distinctive tokens only - no bare /s /q.
const BEST_FLAGS = [
  'silent', 'verysilent', 'quiet', 'unattended', 'passive', 'norestart', 'noreboot',
  '/silent', '/verysilent', '/quiet', '/qn', '/qb', '/passive', '/norestart', '/exenoui',
  '--silent', '--quiet', '--unattended', '/SUPPRESSMSGBOXES', '/SP-',
];
// An identifier is a plausible install OPTION if it contains one of these strong config keywords.
const OPT_KW = /(server|port|hostname|host|username|password|silent|unattended|uninstall|install|datadir|directory|path|url|ipaddress|address|account|mode|token|secret|license|proxy|timeout|reboot|norestart|quiet|registry|subkey|service|config|sync|certificate|database|endpoint|apikey|apiurl)/i;

/**
 * Best-effort, NOISY harvest of candidate switches from ANY binary - for the custom/unrecognized
 * long tail where there's no structural marker. Pulls known flag tokens + identifiers that look like
 * config options (+ the MSI [PROP]/`_Set` signals). Expect false positives; this is an opt-in "try
 * anyway", not the authoritative read. Names only.
 */
export function bestEffortSwitches(buf: ArrayBuffer): { flags: string[]; options: string[]; switches: string[] } {
  const bytes = new Uint8Array(buf);
  const reg = bytes.subarray(0, Math.min(bytes.length, 96 << 20));
  let a = '', w = '';
  try { a = new TextDecoder('windows-1252').decode(reg); } catch { /* ignore */ }
  try { w = new TextDecoder('utf-16le').decode(reg); } catch { /* ignore */ }
  const text = `${a}\n${w}`;

  const flags = new Set<string>();
  for (const tok of BEST_FLAGS) {
    const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const lead = tok[0] === '/' || tok[0] === '-' ? '(?<![\\w/-])' : '(?<![\\w])';
    try { if (new RegExp(lead + esc + '(?![\\w])', 'i').test(text)) flags.add(tok); } catch { /* ignore */ }
  }

  // Harvest option candidates from the UTF-16 (#US) literals only - that's where the app's own
  // strings (CLI args, UI labels) live; the BCL type / P-Invoke names sit in the ASCII metadata
  // heap, so wide-only cuts most framework noise. Then drop verb-prefixed method names.
  const VERB = /^(Get|Set|On|Create|Enumerate|Adjust|Bind|Bound|Detect|Handle|Execute|Apply|Is|Has|Should|Can|Validate|Render|Update|Initialize|Convert|Format|Parse|Load|Save|Read|Write|Add|Remove|Open|Close|Show|Hide|Enable|Disable|Allowed|Denied)/;
  // A real option name is COMPOUND: underscore'd (SERVER_ADDRESS) or multi-word PascalCase
  // (KeystoneServerIpAddress, HostFile) - this drops generic single-word fragments (Server, port,
  // install) and all-lowercase duplicates, which are the bulk of the noise.
  const compound = (id: string): boolean =>
    id.includes('_') || ((id.match(/[A-Z]/g) ?? []).length >= 2 && id !== id.toUpperCase());
  const options = new Set<string>();
  let scanned = 0;
  for (const m of w.matchAll(/[A-Za-z][A-Za-z0-9_]{3,40}/g)) {
    if (++scanned > 4_000_000) break; // safety bound
    const id = m[0];
    if (OPT_KW.test(id) && compound(id) && !VERB.test(id) && !/(Exception|Attribute|Services|Failure|NotFound|ViewModel|Element|Status|Percent|Handle)$/.test(id)) options.add(id);
  }
  for (const m of text.matchAll(/\[([A-Z][A-Z0-9_]{2,})\]/g)) if (isCustomProp(m[1])) options.add(m[1]);          // MSI [PROP] refs
  for (const m of text.matchAll(/\b([A-Z][A-Z0-9_]{2,}?)_Set(?:Default)?(?:_\d+)?\b/g)) if (isCustomProp(m[1])) options.add(m[1]); // AI _Set CAs

  // Both harvests answer "what does this take", so they merge into one list. The written form wins
  // the casing when a token appears both ways (/verbose beats VERBOSE) - the vendor's own spelling
  // in their own usage text is the one worth showing an operator.
  // WIDE TEXT ONLY, for the same reason the identifier harvest above is wide-only, and it is not a
  // nicety. Run over the windows-1252 decode as well and a compressed payload - an MSI cabinet, a 7z
  // SFX - decodes to random letters that produce 60 entries of pure garbage (/a3zeR, -A2p, /a-0),
  // burying any real switch. Measured on PowerShell 7.6.5, GlobalProtect 6.2.8 and the .NET 4.5.2
  // web installer: all noise, no signal. Compressed bytes almost never form plausible UTF-16 runs of
  // ASCII letters, so the wide decode is naturally self-filtering.
  const written = harvestWrittenSwitches(w);
  const bare = new Set(written.map((s) => s.replace(/^[-/]+/, '').toLowerCase()));
  const verbs = harvestCapsVerbTable(w).filter((v) => !bare.has(v.toLowerCase()));

  return {
    flags: [...flags].sort(),
    options: [...options].sort().slice(0, 120),
    switches: [...written, ...verbs].slice(0, 80),
  };
}

/**
 * Switches the binary DOCUMENTS ABOUT ITSELF - `/verbose`, `-force`, `--dry-run` - lifted from its
 * own embedded usage text.
 *
 * WHY THIS EXISTS. The identifier harvest above looks for things that LOOK like config options, and
 * it has two blind spots that hid every real switch of Trellix's FireEyeAgentCleanupToolCmd
 * (reported 2026-09-03, 1 of 9 documented switches surfaced):
 *
 *   1. `compound()` rejects ALL-CAPS tokens (`id !== id.toUpperCase()`), and that binary's entire
 *      verb table is ALL-CAPS - CLEANUP CLEAN REMOVE DETECT QUIET VERBOSE - because it dispatches on
 *      arg.ToUpper(). That is an ordinary .NET pattern, not an oddity.
 *   2. Even allowing caps, OPT_KW gates on config words (server, port, path, install...). "clean",
 *      "verbose", "detect" and "remove" are none of those. They are VERBS, and no keyword list of
 *      config nouns will ever contain them.
 *
 * A leading `/` or `-` sidesteps both, and it is a much stronger signal than any vocabulary: it is
 * the vendor writing down how to invoke their own tool. The binary said
 * `...exe /run=MsiApi,Registry /detect /verbose` in plain text the whole time.
 *
 * Precision comes from the boundaries, not from a keyword list. The lookbehind refuses anything
 * preceded by a word character, `:`, `/`, `\`, `.`, `<` or `>`, which is what separates a real
 * switch from a URL (`http://x`), a path (`a/b`), a date (`2020/01/01`), a format specifier
 * (`{0:yyyy/MM/dd}`), a closing tag (`</div>`) and prose (`and/or`).
 */
function harvestWrittenSwitches(text: string): string[] {
  // Not switches, however they are written: units, prose fragments and markup that survive the
  // boundary test often enough to be worth naming.
  const STOP = new Set([
    'or', 'and', 'no', 'yes', 'on', 'off', 'to', 'in', 'of', 'is', 'as', 'at', 'by',
    'div', 'span', 'html', 'body', 'head', 'br', 'li', 'ul', 'ol', 'td', 'tr', 'th', 'p', 'a', 'b', 'i',
    'sec', 'secs', 'min', 'mins', 'ms', 'kb', 'mb', 'gb', 'am', 'pm', 'utc',
    'null', 'true', 'false', 'nan',
  ]);

  const seen = new Map<string, string>();   // lowercase -> the casing the vendor wrote
  // Terminator is "anything that is not a switch character", NOT a punctuation whitelist. A string
  // in a binary ends at a NUL or a .NET #US length prefix, not at a space - which is exactly why a
  // whitelist version of this found /detect and /run but missed /verbose and /Reboot, both of which
  // are followed immediately by a length byte.
  const re = /(?<![\w:/\\.<>-])([-/]{1,2})([A-Za-z][A-Za-z0-9_-]{1,29})(?![\w-])/g;
  let scanned = 0;
  for (const m of text.matchAll(re)) {
    if (++scanned > 200_000) break;              // safety bound, same spirit as the identifier scan
    const name = m[2];
    const key = name.toLowerCase();
    if (STOP.has(key)) continue;
    if (/^\d/.test(name)) continue;
    // Reject hex-ish / random-looking tokens. Even in the wide decode a little binary data survives
    // as plausible characters and arrives as /A3B4C7, -b4f5g, -Q-U3.
    //
    // The discriminator is letter/digit ALTERNATION, not vowels. A vowel test looks reasonable and
    // is wrong: it throws away /clr, /x64 and /x86, which are real switches on the .NET web
    // installer. Random hex alternates repeatedly (A|3|B|4|C|7 = 5 runs) while a real name changes
    // at most once (x|64, A|1).
    const runsOf = name.match(/[A-Za-z]+|\d+/g) ?? [];
    if (runsOf.length > 2) continue;
    if (!seen.has(key)) seen.set(key, `${m[1]}${name}`);
  }
  return [...seen.values()].sort((a, b) => a.replace(/^[-/]+/, '').toLowerCase()
                                            .localeCompare(b.replace(/^[-/]+/, '').toLowerCase()))
                           .slice(0, 60);
}

/**
 * The ALL-CAPS verb table a tool dispatches on, e.g. `switch (arg.ToUpperInvariant())`.
 *
 * Trellix's AgentCleanupTool stores its whole command set this way - CLEANUP CLEAN REMOVE DETECT
 * FIXMSI QUIET VERBOSE ... - and NONE of it survives the identifier harvest: `compound()` drops
 * all-caps outright, and `OPT_KW` only knows config nouns, never verbs. `/clean` never appears with
 * a slash anywhere in the file, so the written-switch harvest cannot see it either. It is a real
 * switch that is invisible to every other path.
 *
 * The signal is DENSITY, not vocabulary. A dispatch table is a tight run of caps tokens separated
 * only by string terminators, so isolated constants (GUID, HKEY, ERROR) never qualify - it takes a
 * run of several before any of them is reported. That keeps this from becoming a caps-word dump.
 */
function harvestCapsVerbTable(wide: string): string[] {
  const RUN_GAP = 4;        // chars between tokens; #US length prefixes are 1-2
  const MIN_RUN = 5;        // a table, not a coincidence
  const NOISE = /^(TRUE|FALSE|NULL|NONE|ERROR|WARN|INFO|DEBUG|TRACE|HKEY|HKLM|HKCU|GUID|UUID|UTF|ASCII|JSON|HTTP|HTTPS|WIN32|X64|X86|AMD64|SYSTEM|WINDOWS|PROGRAM|COMMON|APPDATA|TEMP)$/;

  const toks: { v: string; s: number; e: number }[] = [];
  for (const m of wide.matchAll(/[A-Z][A-Z0-9]{3,23}/g)) {
    toks.push({ v: m[0], s: m.index!, e: m.index! + m[0].length });
  }

  // A dispatch table is a table of COMMANDS, and command tables in the wild almost always contain at
  // least one of these. A run of caps that contains none of them is something else - and it usually
  // is: a single-file .NET bundle's embedded resource names (ASSEMBLIES, CLASSES, CLRDEBUGINFO,
  // AUXILIARY) form a dense space-free run that passes every structural test and is pure noise.
  // Measured on RFF.Agent.exe, which produced 30+ of them before this gate.
  const VERB_ANCHOR = /^(HELP|QUIET|SILENT|VERBOSE|INSTALL|UNINSTALL|CLEAN|CLEANUP|REMOVE|DETECT|FORCE|LIST|VERSION|REPAIR|UPGRADE|EXTRACT|STATUS|START|STOP|RESTART|ENABLE|DISABLE|BACKUP|RESTORE|IMPORT|EXPORT|SCAN|REBOOT)$/;

  const out = new Set<string>();
  let run: typeof toks = [];
  const flush = () => {
    if (run.length >= MIN_RUN && run.some((t) => VERB_ANCHOR.test(t.v)))
      for (const t of run) if (!NOISE.test(t.v)) out.add(t.v);
    run = [];
  };
  for (const t of toks) {
    if (run.length) {
      const prev = run[run.length - 1];
      const gap = wide.slice(prev.e, t.s);
      // A SPACE in the gap means prose, not a table. Caps prose is common - licence headers
      // ("THE SOFTWARE IS PROVIDED AS IS, WITHOUT WARRANTY") and banner text - and without this it
      // sails through the density test and reports ASSEMBLIES, AUXILIARY, ADDITIONAL as switches
      // (measured on RFF.Agent.exe). A #US string table separates entries with length prefixes and
      // NULs, never spaces, so this splits the two cleanly.
      if (t.s - prev.e > RUN_GAP || /[ \t]/.test(gap)) flush();
    }
    run.push(t);
  }
  flush();
  return [...out].sort().slice(0, 60);
}

/**
 * Identify the installer engine and return its command matrix.
 *
 * Order matters: the distinctive engine markers (MSI header, .wixburn section, Inno/NSIS/
 * InstallShield loader strings) are checked BEFORE the generic 7z/RAR archive signatures,
 * which are short and can appear coincidentally inside compressed payloads. So an Inno/NSIS
 * installer that happens to embed a 7z blob is still reported as Inno/NSIS.
 */
export function detectInstaller(buf: ArrayBuffer, fileName?: string, totalSize?: number): DetectionResult {
  const r = detectCore(buf, fileName);
  r.arch = describeArchitecture(r, new Uint8Array(buf));
  // Large files are identified from a head slice (the page slices before reading, so a 300+ MB
  // bundle no longer freezes the tab on full-buffer scans). Say so honestly - and why it's safe.
  if (totalSize != null && totalSize > buf.byteLength) {
    const totMb = Math.round(totalSize / 1048576);
    const headMb = Math.round(buf.byteLength / 1048576);
    // "nothing is lost" is true for STUB-FRONTED engines (Inno/NSIS/Burn/InstallShield), whose
    // markers and config all sit at the front. It was NOT true for MSI - an OLE compound file's
    // directory and streams can live past the head, so a truncated read produced an MSI with zero
    // properties and no warning. The caller now reads MSIs in full (CFB magic sniff in the drop
    // handler), so this note only ever describes the stub engines it was written for. Keep it
    // accurate: if a future engine also needs the tail, exempt it there too rather than widening
    // this claim.
    r.notes = `${r.notes ? r.notes + ' ' : ''}Large file (${totMb} MB): identified from its first ${headMb} MB. This engine's stub and markers live at the front of the file, so nothing is lost by skipping the payload.`;
  }
  return r;
}

function detectCore(buf: ArrayBuffer, fileName?: string): DetectionResult {
  const bytes = new Uint8Array(buf);
  const exe = fileName ?? 'setup.exe';
  const msi = fileName ?? 'package.msi';

  // 1a) Windows Installer patch (.msp) or transform (.mst): the same OLE container as an MSI, told apart by the root
  // CLSID (the file name only as a fallback). Read as an MSI they showed "msiexec /i" for a patch, which fails
  // (Siskiyou CU, Foxit patches, 2026-12-18).
  if (startsWith(bytes, SIG.cfb)) {
    const ext = (fileName ?? '').toLowerCase().match(/\.(msp|mst)$/)?.[1] as 'msp' | 'mst' | undefined;
    const kind = windowsInstallerKind(buf) ?? ext ?? null;
    const guids = (s?: string) => (s ?? '').match(/\{[0-9A-Fa-f-]{36}\}/g) ?? [];
    if (kind === 'msp') {
      const si = readSummaryStrings(buf);
      const f = fileName ?? 'patch.msp';
      const patchCode = guids(si?.[9])[0];
      const targets = guids(si?.[7]);
      return {
        engine: 'msp',
        label: 'Windows Installer patch (MSP)',
        commands: [
          { label: 'Apply patch (silent)', cmd: `msiexec /p "${f}" /qn /norestart` },
          { label: 'Remove patch (silent)', cmd: targets[0] && patchCode
              ? `msiexec /package ${targets[0]} /uninstall ${patchCode} /qn /norestart`
              : `msiexec /package <ProductCode> /uninstall <PatchCode> /qn /norestart` },
        ],
        modifiers: '/qn (no UI) · /norestart · /l*v "C:\\out.log" (verbose log) · REINSTALLMODE / REINSTALL only if the vendor documents them',
        confidence: 'high',
        notes:
          'A patch updates a product that is already installed: msiexec /p applies it to the product it targets and exits ' +
          '1642 on a computer without that product (or with a version the patch does not cover). Deploy it to computers ' +
          'that have the product, or install the full MSI instead.' +
          (targets.length ? ` It targets ProductCode ${targets.slice(0, 3).join(', ')}${targets.length > 3 ? ` and ${targets.length - 3} more` : ''}.` : ''),
        product: si?.[3] || undefined,
        company: si?.[4] || undefined,
        fileName,
      };
    }
    if (kind === 'mst') {
      const si = readSummaryStrings(buf);
      const f = fileName ?? 'custom.mst';
      const target = guids(si?.[9])[0];
      return {
        engine: 'mst',
        label: 'Windows Installer transform (MST)',
        commands: [
          { label: 'Install the MSI with this transform (silent)', cmd: `msiexec /i "<product>.msi" TRANSFORMS="${f}" /qn /norestart` },
        ],
        modifiers: 'Several transforms: TRANSFORMS="first.mst;second.mst", applied left to right',
        confidence: 'high',
        notes:
          'A transform never runs on its own. It changes an MSI as that MSI installs, so it goes with the MSI it was made ' +
          'for: put it next to the MSI (or give its full path) and name it in TRANSFORMS=.' +
          (target ? ` It was made for ProductCode ${target}.` : ''),
        fileName,
      };
    }
  }

  // 1) MSI / OLE compound document
  if (startsWith(bytes, SIG.cfb)) {
    // Deep-parse the MSI database (property matrix + uninstall-replay). Never throws out - a
    // parse failure just falls back to the generic file-path commands below.
    // (No initializer: both branches assign, and an `= null` here is a dead store RFF.Web's
    // stricter lint rejects - the copies must stay byte-identical, so it is dead everywhere.)
    let analysis: MsiAnalysis | null;
    try { analysis = analyzeMsi(buf); } catch { analysis = null; }
    const code = analysis?.productCode;
    // Prefer the real ProductCode GUID for repair/uninstall - it works regardless of the .msi's path.
    const byCode = (op: string) => (code ? `msiexec ${op} ${code} /qn /norestart` : `msiexec ${op} "${msi}" /qn /norestart`);
    // Dual-purpose package (ALLUSERS=2 + MSIINSTALLPERUSER=1): without ALLUSERS=1 it installs per-user, and as SYSTEM
    // the Arduino IDE MSI failed outright (1603). User report 2026-10-20; lab-proven, see MsiAnalysis.dualPurpose.
    const allUsers = analysis?.dualPurpose ? ' ALLUSERS=1' : '';
    const dirProp = analysis?.installDirProperty ?? 'INSTALLDIR';

    return {
      engine: 'msi',
      label: 'Windows Installer (MSI)',
      commands: [
        { label: allUsers ? 'Install (silent, all users)' : 'Install (silent)', cmd: `msiexec /i "${msi}"${allUsers} /qn /norestart` },
        { label: 'Repair (silent)',         cmd: byCode('/f') },
        { label: 'Uninstall (silent)',      cmd: byCode('/x') },
        // "Admin install" read as "install as admin" to a real user (2026-10-20): it only unpacks files, so say so.
        { label: 'Admin install (extract only - does not install)', cmd: `msiexec /a "${msi}" TARGETDIR="C:\\Path" /qn` },
      ],
      modifiers:
        '/qn (no UI) · /qb (basic UI) · /norestart · /l*v "C:\\out.log" (verbose log) · ' +
        `PROP=VALUE public properties (e.g. ${dirProp}="C:\\Apps")`,
      confidence: 'high',
      notes:
        (allUsers
          ? 'Dual-purpose package that defaults to per-user (ALLUSERS=2 with MSIINSTALLPERUSER=1): without ALLUSERS=1 it installs for one user ' +
            'only, and run as SYSTEM, the way deployment tools run it, it can fail outright (Arduino IDE 2.3.10 exited ' +
            '1603 in the lab). ALLUSERS=1 makes it a machine-wide install into Program Files for every user. '
          : '') +
        (analysis?.installDirProperty && analysis.installDirProperty !== 'INSTALLDIR'
          ? `The install folder is set with ${analysis.installDirProperty}="C:\\Apps\\..." - INSTALLDIR is ignored by this package. `
          : '') +
        'MSI silent install is ALWAYS /qn - no guessing. /a is an administrative install (unpacks the ' +
        'payload to a network point - the MSI equivalent of a layout). Repair flags can be tuned ' +
        '(/fa reinstalls all files, /fvomus forces a full repair). (.msp patches install with /p; ' +
        '.mst transforms apply via TRANSFORMS=.)',
      // Property-table metadata is authoritative for an MSI; the PE version-resource heuristic
      // doesn't apply to OLE files, so analysis is the primary source here.
      product: analysis?.productName ?? readVersionString(bytes, 'ProductName'),
      version: analysis?.productVersion ?? readVersionString(bytes, 'ProductVersion'),
      company: analysis?.manufacturer ?? readVersionString(bytes, 'CompanyName'),
      fileName,
      msi: analysis ?? undefined,
    };
  }

  // MSIX / AppX - a ZIP package (not a PE); installs via PowerShell/DISM, not msiexec.
  if (startsWith(bytes, SIG.zip) && (has(bytes, SIG.appxManifest) || has(bytes, SIG.appxBundle))) {
    const pkg = fileName ?? 'app.msix';
    return {
      engine: 'msix',
      label: 'MSIX / AppX package',
      commands: [
        { label: 'Install (current user)',        cmd: `Add-AppxPackage -Path "${pkg}"` },
        { label: 'Provision (all users / image)', cmd: `Add-AppxProvisionedPackage -Online -PackagePath "${pkg}" -SkipLicense` },
        { label: 'Uninstall',                     cmd: 'Get-AppxPackage *<Name>* | Remove-AppxPackage' },
      ],
      modifiers:
        'PowerShell-native - there is no /qn. Per-user: Add-AppxPackage. All-users / image: ' +
        'Add-AppxProvisionedPackage -Online (add -LicensePath for a licensed bundle, or -SkipLicense to ' +
        'stage without one). DISM equivalent: dism /online /add-provisionedappxpackage /packagepath:"…".',
      confidence: 'high',
      notes:
        'MSIX/AppX is a signed, ZIP-based package - it installs through PowerShell (or DISM), not msiexec, ' +
        'so there is no silent switch; the cmdlets are inherently non-interactive. Add-AppxPackage installs ' +
        'for the current user; Add-AppxProvisionedPackage -Online stages it for all users + new profiles ' +
        '(the fleet-deploy path). The package must be code-signed and trusted by the machine (or sideloading ' +
        'enabled). .msixbundle / .appxbundle install the same way.',
      fileName,
    };
  }

  // Anything else must be a PE to be a Windows installer.
  if (!startsWith(bytes, SIG.mz)) {
    return {
      engine: 'not-installer',
      label: 'Not a Windows installer',
      commands: [],
      confidence: 'none',
      notes:
        "No MZ/PE or MSI (OLE) header, so this isn't a Windows installer executable. If it's a " +
        '.zip / .7z / .cab, extract it and check the contents.',
      fileName,
    };
  }

  // Scope the version-string scan to the actual VS_VERSIONINFO blob (falls back to a whole-file
  // scan only if the resource tree can't be walked) - see findVersionResource for why.
  const verBlob = findVersionResource(bytes) ?? bytes;
  const meta = {
    product: readVersionString(verBlob, 'ProductName'),
    version: readVersionString(verBlob, 'ProductVersion'),
    company: readVersionString(verBlob, 'CompanyName'),
    fileName,
  };

  // 2) WiX Burn bundle - section-table parse first (exact + instant, e.g. Sony Catalyst Browse's
  // 334 MB bundle), loose ASCII scan as the fallback for oddly-linked stubs.
  if (peHasSection(bytes, '.wixburn') || has(bytes, SIG.wixBurn)) {
    return {
      ...meta,
      engine: 'wix-burn',
      label: 'WiX Burn bundle',
      commands: [
        { label: 'Install (silent)',   cmd: `${exe} /install /quiet /norestart` },
        { label: 'Repair (silent)',    cmd: `${exe} /repair /quiet /norestart` },
        { label: 'Uninstall (silent)', cmd: `${exe} /uninstall /quiet /norestart` },
        { label: 'Extract / layout',   cmd: `${exe} /layout "C:\\Path" /quiet` },
      ],
      modifiers:
        '/passive (progress only, no prompts) · /quiet (no UI at all) · /norestart · ' +
        '/log "C:\\out.log" (verbose log)',
      confidence: 'high',
      notes:
        '/install is the default verb - you can drop it (/quiet /norestart alone installs), but it ' +
        'reads clearer in a deploy script. /repair, /uninstall and /layout are Burn-engine built-ins - ' +
        'identical for every Burn bundle, not specific to this one. /layout copies the bundle + all ' +
        'payloads to a folder for redistribution. A Burn bootstrapper usually chains one or more MSIs ' +
        'internally. ' +
        'Caveat for VENDOR bundles: /quiet is honored by the engine, but a bundle built with a CUSTOM ' +
        'bootstrapper app (rather than the standard WiX one) can ignore it and pop a wizard anyway - a ' +
        'defect in that installer, not a switch you can fix (seen on Sony Catalyst Browse). When that ' +
        'happens, extract the chain and drive it yourself: 7-Zip opens a Burn .exe directly, or run ' +
        '/layout to unpack the inner prerequisite (e.g. vc_redist.x64.exe) + MSI, then ' +
        '`vc_redist.x64.exe /install /quiet /norestart` followed by `msiexec /i App.msi /qn /norestart`.',
    };
  }

  // 3) Inno Setup
  if (has(bytes, SIG.inno) || has(bytes, SIG.innoData)) {
    return {
      ...meta,
      engine: 'inno',
      label: 'Inno Setup',
      commands: [
        { label: 'Install (silent)',   cmd: `${exe} /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-` },
        { label: 'Uninstall (silent)', cmd: '"%ProgramFiles%\\<App>\\unins000.exe" /VERYSILENT /SUPPRESSMSGBOXES' },
      ],
      modifiers:
        '/SILENT (progress bar only) vs /VERYSILENT (nothing) · /SUPPRESSMSGBOXES · /NORESTART · ' +
        '/SP- (skip the "this will install…" prompt) · /ALLUSERS or /CURRENTUSER (install mode) · ' +
        '/DIR="C:\\Path" · /LOG="C:\\out.log"',
      confidence: 'high',
      // Engine-level trap, not an app-level one - see the `warning` field's doc comment. Two apps
      // confirmed on a restored VM baseline (GIMP 3.2.4, Greenshot 1.3.315): the silent flags are
      // correct and the install still never completes as SYSTEM.
      warning:
        'If a silent install HANGS FOREVER or exits 1 "Setup failed to initialize", the cause is ' +
        'usually Inno\'s "Select Setup Install Mode" page (install for me only / for all users). It ' +
        'is a WIZARD PAGE, not a message box, and it is shown BEFORE the silent machinery engages - ' +
        'so /VERYSILENT and /SUPPRESSMSGBOXES do not suppress it. Under a deployment tool (SYSTEM, ' +
        'session 0) there is nobody to answer it. Adding /ALLUSERS (machine-wide) or /CURRENTUSER ' +
        'skips the page. It is not in the command above because Inno only accepts those flags when ' +
        'the installer opted in (PrivilegesRequiredOverridesAllowed includes commandline), and ' +
        'whether THIS one did cannot be read from the binary without unpacking its compiled setup ' +
        'script. So: try it first when a silent Inno install stalls, and verify on one machine ' +
        'before you push it to a fleet.',
      notes:
        'Inno has no separate repair/layout verb - reinstalling over the top repairs. The generated ' +
        'unins000.exe in the install dir is the uninstaller. Its path is only a guess here - read the ' +
        'real one from the app\'s UninstallString in the registry after a test install.',
    };
  }

  // 4) NSIS
  if (has(bytes, SIG.nsis)) {
    return {
      ...meta,
      engine: 'nsis',
      label: 'NSIS (Nullsoft Scriptable Install System)',
      commands: [
        { label: 'Install (silent)',   cmd: `${exe} /S` },
        { label: 'Uninstall (silent)', cmd: '"%ProgramFiles%\\<App>\\Uninstall.exe" /S' },
      ],
      modifiers: '/D=C:\\Path sets the target - it must be LAST and UNQUOTED, even with spaces in the path',
      confidence: 'medium',
      notes:
        '/S is case-SENSITIVE. Silent support is technically author-optional, but the vast majority ' +
        'of NSIS installers honor /S. NSIS has no repair or layout verb.',
    };
  }

  // 5) InstallShield
  if (has(bytes, SIG.installShield)) {
    return {
      ...meta,
      engine: 'installshield',
      label: 'InstallShield',
      commands: [
        { label: 'Install (silent)', cmd: `${exe} /s /v"/qn"` },
      ],
      modifiers: '/v"…" forwards args to the inner msiexec (e.g. /v"/qn INSTALLDIR=\\"C:\\Apps\\"")',
      confidence: 'medium',
      notes:
        'InstallShield is the inconsistent one. Modern MSI-backed setups take /s /v"/qn" (the /v ' +
        'forwards args to the inner msiexec). Older InstallScript setups need a recorded response ' +
        'file: run setup.exe /r to record, then setup.exe /s /f1"C:\\setup.iss". Often it just ' +
        'wraps an MSI you can extract (7-Zip, or setup.exe /a) and run directly.',
    };
  }

  // 6) Advanced Installer EXE bootstrapper (wraps an MSI). Checked before the generic SFX
  //    signatures because AI EXEs embed a compressed cab/MSI that can trip the 7z/RAR markers.
  if (has(bytes, SIG.advInstaller) || has(bytes, utf16('Advanced Installer'))) {
    // Read THIS build: its AI version + the switches actually present in the binary.
    const ai = readAdvancedInstaller(bytes);
    const present = ai.switches.length ? AI_SWITCHES.filter((s) => ai.switches.includes(s.flag)) : AI_SWITCHES;
    const switchList = present.map((s) => s.label).join(' · ');
    return {
      ...meta,
      engine: 'advanced-installer',
      label: 'Advanced Installer package',
      engineVersion: ai.version ? `Advanced Installer ${ai.version}` : undefined,
      customProperties: ai.customProperties.length ? ai.customProperties : undefined,
      commands: [
        { label: 'Install (silent)',   cmd: `${exe} /exenoui /qn` },
        { label: 'Uninstall (silent)', cmd: `${exe} /x /exenoui /qn` },
        { label: 'Extract the MSI',    cmd: `${exe} /extract "C:\\Path"` },
      ],
      modifiers:
        `${switchList} · plus any msiexec arg (/qn /qb /norestart, /l*v "C:\\msi.log", INSTALLDIR= and PROP=VALUE)`,
      confidence: 'high',
      notes:
        (ai.version ? `Read from this build: Advanced Installer ${ai.version}. ` : '') +
        'The switches above are the bootstrapper\'s own (detected in this binary); everything else ' +
        'forwards to the embedded MSI - so /qn, /qb, /norestart, /l*v "log" and PROPERTY=VALUE all work. ' +
        "Put EXE switches before the msiexec ones; uninstall with /x (or msiexec /x {ProductCode}). The " +
        "MSI's CUSTOM public properties (the package-specific switches) are compressed inside and can't be " +
        'read here - run /extract and drop the resulting MSI back in for its full property list.',
    };
  }

  // Squirrel.Windows (Electron / .NET desktop apps - Teams classic, Discord, …)
  if (has(bytes, SIG.squirrel)) {
    return {
      ...meta,
      engine: 'squirrel',
      label: 'Squirrel installer',
      commands: [
        { label: 'Install (silent)',   cmd: `${exe} --silent` },
        { label: 'Uninstall (silent)', cmd: '"%LocalAppData%\\<App>\\Update.exe" --uninstall -s' },
      ],
      modifiers:
        '--silent suppresses the install flash. Squirrel is PER-USER (installs under %LocalAppData%) - ' +
        'there is no system-wide install, so fleet deploys must run it in the user context, not as SYSTEM.',
      confidence: 'medium',
      notes:
        'Squirrel.Windows - common for Electron and .NET desktop apps. Setup.exe installs per-user to ' +
        '%LocalAppData%\\<App> and is mostly silent already; --silent hides the progress flash. Uninstall ' +
        "via the app's Update.exe --uninstall -s.",
    };
  }

  // InstallAware native setup
  if (has(bytes, SIG.installAware)) {
    return {
      ...meta,
      engine: 'installaware',
      label: 'InstallAware setup',
      commands: [{ label: 'Install (silent)', cmd: `${exe} /s` }],
      modifiers: '/s (silent) · pass setup variables as NAME="value" on the command line · /l "C:\\Windows\\Temp\\setup.log" (log)',
      confidence: 'medium',
      notes:
        "InstallAware native installer. /s runs silently using each dialog's default values; override them " +
        'by passing the setup variables as command-line parameters (NAME="value") - no response file needed. ' +
        'If it wraps an MSI, msiexec options may also pass through.',
    };
  }

  // BitRock / VMware InstallBuilder (cross-platform)
  if (has(bytes, SIG.installBuilder) || has(bytes, ascii('BitRock'))) {
    return {
      ...meta,
      engine: 'installbuilder',
      label: 'BitRock InstallBuilder',
      commands: [{ label: 'Install (silent)', cmd: `${exe} --mode unattended` }],
      modifiers: '--mode unattended (silent) · --unattendedmodeui none|minimal · --prefix "C:\\App" (dir) · --<optionname> <value> (prefilled answers)',
      confidence: 'medium',
      notes:
        'BitRock/VMware InstallBuilder - common for cross-platform apps (PostgreSQL, Bitnami stacks). ' +
        '--mode unattended takes the configured defaults; preset answers with --<optionname> <value> ' +
        '(run --help to list them), and --unattendedmodeui none hides the progress bar.',
    };
  }

  // Wise Installation System (legacy)
  if (has(bytes, SIG.wise) || has(bytes, ascii('Wise Installation'))) {
    return {
      ...meta,
      engine: 'wise',
      label: 'Wise Installation (legacy)',
      commands: [{ label: 'Install (silent)', cmd: `${exe} /s` }],
      modifiers: '/s (silent) - Wise is CASE-SENSITIVE and finicky: if /s does nothing, try /S, or a recorded response file (setup.exe /s "C:\\resp.txt")',
      confidence: 'low',
      notes:
        'Wise Installation System - an old, discontinued engine. /s is the documented silent flag, but Wise ' +
        'is notoriously inconsistent: some builds need /S (uppercase), some need a recorded response file ' +
        '(record with setup.exe /r). Test in a VM - and note many Wise setups wrap an MSI you can extract instead.',
    };
  }

  // A .NET app that matched no known installer engine → a custom installer with bespoke switches.
  // Require the _CorExeMain managed entry stub - NOT just the "mscoree.dll" string, which also
  // appears in native self-extractors (e.g. Citrix's CAB bootstrapper) that merely bundle a CLR
  // component. A genuine 7-Zip SFX has a native stub too, so it falls through to the SFX branch.
  if (has(bytes, SIG.corExeMain)) {
    const embeds7z = has(bytes, SIG.sevenZip);
    return {
      ...meta,
      engine: 'dotnet',
      label: 'Custom installer (.NET)',
      commands: [],
      confidence: 'low',
      notes:
        "This is a .NET application that parses its OWN command-line switches - there's no universal " +
        'silent flag. The switch names (often NAME=value pairs, plus a bare "silent") are defined in ' +
        "code and look identical to the app's other strings to a scanner, so they can't be read out " +
        'reliably. ' +
        (embeds7z
          ? 'It embeds a 7-Zip payload it extracts itself, so it is NOT a standard 7-Zip SFX you can just unpack. '
          : '') +
        'Check the vendor docs, or try common patterns in a throwaway VM (NAME=value, silent, /silent, ' +
        '/S, /quiet). Apps like this are exactly what the community catalog (coming) will carry, keyed by name/hash.',
    };
  }

  // 7) Self-extractors (checked AFTER the engine markers above)
  if (has(bytes, SIG.rar)) {
    return {
      ...meta,
      engine: 'sfx-winrar',
      label: 'WinRAR self-extracting archive',
      commands: [
        { label: 'Extract (silent)', cmd: `${exe} /S` },
      ],
      confidence: 'medium',
      notes:
        '/S suppresses the WinRAR extractor dialog. Whatever it launches after extracting (the ' +
        'INNER installer) has its own silent switch - identify that to be fully silent.',
    };
  }
  if (has(bytes, SIG.sevenZip)) {
    const cfg = has(bytes, SIG.sfxConfig);
    return {
      ...meta,
      engine: 'sfx-7z',
      label: '7-Zip self-extracting archive',
      commands: [],
      confidence: 'low',
      notes:
        `Self-extracting 7-Zip archive${cfg ? ' (with an embedded SFX RunProgram config)' : ''}. ` +
        "There's no universal silent switch - extract it (7-Zip ▸ Open archive, or `7z x file.exe`) " +
        'to find the INNER installer, then use that engine’s silent flag.' +
        (cfg ? ' Its ;!@Install@! config block defines what runs after extraction.' : ''),
    };
  }

  // 7) Unrecognized PE
  return {
    ...meta,
    engine: 'unknown-exe',
    label: 'Unrecognized installer (custom or packed EXE)',
    commands: [],
    confidence: 'none',
    notes:
      "Couldn't identify the engine from static signatures - it's a custom or packed installer. " +
      'Try common switches in a throwaway VM: /S, /silent, /quiet, /qn, /verysilent, /exenoui. ' +
      'Check the vendor docs, or extract it with 7-Zip to see if there’s an MSI inside. Found ' +
      'the switch? Add it to the community catalog so the next admin doesn’t have to dig.',
  };
}
