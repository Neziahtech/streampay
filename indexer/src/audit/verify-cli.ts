/**
 * Offline verification for audit export bundles (issue #803).
 *
 * Usage:
 *   node dist/audit/verify-cli.js bundle.json [--pubkey G...]
 *   node dist/audit/verify-cli.js records.csv --manifest manifest.json [--pubkey G...]
 *
 * No network, no indexer: the bundle and (ideally) the operator public key
 * pinned out of band are the whole input. Exit status is non-zero unless the
 * manifest signature and the full hash chain verify; coverage warnings from
 * the signed manifest are printed either way, because a bundle can be
 * authentic and still cover a range with known gaps.
 */
import { readFileSync } from "node:fs";
import {
  parseAuditCsv,
  verifyAuditBundle,
  type AuditBundle,
  type AuditManifest,
} from "./audit-export.js";

function fail(message: string): never {
  console.error(`audit-verify: ${message}`);
  process.exit(2);
}

const args = process.argv.slice(2);
let bundlePath: string | undefined;
let manifestPath: string | undefined;
let pinnedPublicKey: string | undefined;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--manifest") manifestPath = args[++i] ?? fail("--manifest needs a path");
  else if (arg === "--pubkey") pinnedPublicKey = args[++i] ?? fail("--pubkey needs a Stellar public key");
  else if (arg.startsWith("--")) fail(`unknown flag ${arg}`);
  else if (bundlePath === undefined) bundlePath = arg;
  else fail(`unexpected argument ${arg}`);
}
if (!bundlePath) {
  fail("usage: verify-cli.js bundle.json [--pubkey G...] | records.csv --manifest manifest.json [--pubkey G...]");
}

let bundle: AuditBundle;
try {
  if (bundlePath.endsWith(".csv")) {
    if (!manifestPath) fail("a CSV export needs its manifest: --manifest manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as AuditManifest;
    bundle = { manifest, records: parseAuditCsv(readFileSync(bundlePath, "utf8")) };
  } else {
    bundle = JSON.parse(readFileSync(bundlePath, "utf8")) as AuditBundle;
  }
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}

const result = verifyAuditBundle(bundle, { pinnedPublicKey });
const { manifest } = bundle;
console.log(
  `range ${manifest.range.fromLedger}-${manifest.range.toLedger}: ${result.recordCount} record(s), ` +
    `chain head ${result.chainHead ?? "none"}, complete=${manifest.complete}, signer ${manifest.signerPublicKey}` +
    (pinnedPublicKey ? " (pinned)" : " (NOT pinned — pass --pubkey to check the operator key out of band)"),
);
for (const warning of result.warnings) console.log(`coverage warning: ${warning}`);
if (!result.ok) {
  for (const error of result.errors) console.error(`FAIL: ${error}`);
  process.exit(1);
}
console.log("OK: manifest signature and hash chain verify");
