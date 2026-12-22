// Catalog matching + {file} substitution. Run: npm run test:catalog
// Dropbox case from a 2026-11-10 report: the offline installer reads as a 7-Zip SFX with no version info,
// so the catalog (matched by file name) is the only source of the switch, and the vendor's own file name
// has spaces, which a bare {file} turned into a broken command line.
import { detectInstaller } from '../src/lib/installerDetect';
import { CATALOG, lookupCatalog, fillCatalogCmd } from '../src/lib/catalog';

let bad = 0, n = 0;
const eq = (what: string, got: unknown, want: unknown) => {
  n++;
  if (got !== want) { console.log(`FAIL  ${what}\n      got:  ${String(got)}\n      want: ${String(want)}`); bad++; }
};

// Stand-in bytes: MZ header + a 7z signature, no version resource (what the real file gave the page).
const stub = new Uint8Array(4096);
stub.set([0x4d, 0x5a], 0);
stub.set([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], 2048);

for (const name of ['Dropbox_278.4.4020_Offline_Installer.x64.exe', 'Dropbox 278.4.4020 Offline Installer.x64.exe']) {
  const r = detectInstaller(stub.buffer, name);
  eq(`${name}: engine`, r.engine, 'sfx-7z');
  const cat = lookupCatalog({ product: r.product, fileName: r.fileName });
  eq(`${name}: catalog`, cat?.name, 'Dropbox');
  const q = /\s/.test(name) ? `"${name}"` : name;
  eq(`${name}: install`, cat && fillCatalogCmd(cat.install, name), `${q} /S`);
  eq(`${name}: uninstall`, cat?.uninstall && fillCatalogCmd(cat.uninstall, name),
    '"%ProgramFiles(x86)%\\Dropbox\\Client\\DropboxUninstaller.exe" /InstallType:MACHINE /S');
}
eq('no catalog for an unrelated 7z SFX', lookupCatalog({ fileName: 'Some_Other_Tool_Setup.exe' }), null);

// Substitution rules.
eq('bare, no spaces', fillCatalogCmd('{file} /S', 'a.exe'), 'a.exe /S');
eq('bare, spaces', fillCatalogCmd('{file} /S', 'a b.exe'), '"a b.exe" /S');
eq('already quoted, spaces', fillCatalogCmd('msiexec /i "{file}" /qn', 'a b.msi'), 'msiexec /i "a b.msi" /qn');
eq('already quoted, no spaces', fillCatalogCmd('msiexec /i "{file}" /qn', 'a.msi'), 'msiexec /i "a.msi" /qn');
eq('no placeholder', fillCatalogCmd('"%ProgramFiles%\\x.exe" /S', 'a b.exe'), '"%ProgramFiles%\\x.exe" /S');

// Foxit PDF Editor's EXE is a Burn bundle reporting the MSI's product name; it gets the extract entry (2026-12-21).
eq('Foxit Editor EXE bundle by file + product', lookupCatalog({ product: 'Foxit PDF Editor', fileName: 'FoxitPDFEditor202622_L10N_Setup_Website_x64.exe' })?.name, 'Foxit PDF Editor (EXE bundle)');
eq('Foxit Editor extracted MSI', lookupCatalog({ product: 'Foxit PDF Editor', fileName: 'FoxitSetup.msi' })?.name, 'Foxit PDF Editor');
// Foxit Reader (free) vs Foxit PDF Editor (licensed; KEYCODE optional since subscription seats sign in). The Editor entry comes first and used to claim
// the Reader's MSI by its product name and its "..._Setup_x64.msi" file name (2026-11-11).
eq('Foxit Reader MSI by product', lookupCatalog({ product: 'Foxit PDF Reader', fileName: 'FoxitPDFReader202621_L10N_Setup_x64.msi' })?.name, 'Foxit PDF Reader');
eq('Foxit Reader MSI by file only', lookupCatalog({ fileName: 'FoxitPDFReader202621_L10N_Setup_x64.msi' })?.name, 'Foxit PDF Reader');
eq('Foxit Editor by product', lookupCatalog({ product: 'Foxit PDF Editor', fileName: 'x.msi' })?.name, 'Foxit PDF Editor');
eq('Foxit Editor by file', lookupCatalog({ fileName: 'FoxitPDFEditor20262_enu_Setup.msi' })?.name, 'Foxit PDF Editor');
eq('Microsoft OpenJDK 17 is not the 21 entry', lookupCatalog({ product: 'Microsoft Build of OpenJDK  17.0.21.0.2+1 (x64)', fileName: 'microsoft-jdk-17.0.21.0.2-windows-x64.msi' })?.name, 'Microsoft Build of OpenJDK 17');
eq('Microsoft OpenJDK 21', lookupCatalog({ product: 'Microsoft Build of OpenJDK  21.0.12.1+1 (x64)', fileName: 'microsoft-jdk-21.0.12.1-windows-x64.msi' })?.name, 'Microsoft Build of OpenJDK 21');
eq('Audacity 4 MSI', lookupCatalog({ product: 'Audacity 4.0', fileName: 'audacity-win-4.0.2-x86_64.msi' })?.name, 'Audacity 4 (MSI)');
eq('Audacity 3 exe stays on the Inno entry', lookupCatalog({ product: 'Audacity', fileName: 'audacity-win-3.7.8-64bit.exe' })?.name, 'Audacity');
eq('ODBC 17 MSI (named msodbcsql.msi, like 18)', lookupCatalog({ product: 'Microsoft ODBC Driver 17 for SQL Server', fileName: 'msodbcsql.msi' })?.name, 'Microsoft ODBC Driver 17 for SQL Server');
eq('ODBC 18 MSI', lookupCatalog({ product: 'Microsoft ODBC Driver 18 for SQL Server', fileName: 'msodbcsql.msi' })?.name, 'Microsoft ODBC Driver 18 for SQL Server');
eq('Wireshark current file name', lookupCatalog({ fileName: 'Wireshark-4.6.9-x64.exe' })?.name, 'Wireshark');

// No catalog command may use start with a non-empty first quoted argument (start takes it as the title).
for (const e of CATALOG) for (const c of [e.install, e.uninstall ?? '']) {
  if (/\bstart\s+"[^"]/i.test(c)) { n++; bad++; console.log(`FAIL  ${e.name}: start with a quoted title: ${c}`); }
}

console.log(bad === 0 ? `all ${n} cases ok` : `${bad} of ${n} wrong`);
if (bad) process.exitCode = 1;
