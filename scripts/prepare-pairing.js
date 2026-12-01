// Apply a guarded startup patch so the pairing socket uses the WhatsApp Web
// version returned by the installed Baileys library, rather than forcing a
// potentially stale hard-coded protocol version.
const fs = require('fs');
const path = require('path');

const serverPath = path.join(__dirname, '..', 'server.js');
let source = fs.readFileSync(serverPath, 'utf8');
const start = '        const BASELINE_VERSION = [2, 3000, 1042466098];';
const end = '        } catch {}';
const startAt = source.indexOf(start);

if (startAt !== -1) {
  const endAt = source.indexOf(end, startAt);
  if (endAt === -1) throw new Error('Could not locate the end of the pairing version block; refusing to modify server.js.');

  const versionSelection = `        let version;\n        try {\n            const latest = await Promise.race([\n                fetchLatestBaileysVersion(),\n                new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 8000)),\n            ]);\n            if (Array.isArray(latest?.version) && latest.version.every(Number.isInteger)) {\n                version = latest.version;\n            }\n        } catch (e) {\n            console.warn("Could not fetch the current WhatsApp Web version; using the Baileys default:", e.message);\n        }`;
  source = source.slice(0, startAt) + versionSelection + source.slice(endAt + end.length);
  const socketVersion = '            version,';
  if (!source.includes(socketVersion)) throw new Error('Could not locate the socket version option; refusing to modify server.js.');
  source = source.replace(socketVersion, '            ...(version ? { version } : {}),');
  fs.writeFileSync(serverPath, source);
} else if (source.includes('const BASELINE_VERSION')) {
  throw new Error('Unexpected pairing version block; refusing to modify server.js.');
}
