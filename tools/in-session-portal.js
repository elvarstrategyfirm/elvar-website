#!/usr/bin/env node
// In-Session Portal data tool (coach-only page at /in-session). No secrets live in this file.
// Everything about clients is stored encrypted in /in-session/vault.json, names included.
// Each client's entry is sealed with the vault's PUBLIC key, so adding or updating prep never needs the coach's password.
// Opening it needs the private key, which is itself locked with the coach's password (PBKDF2-SHA256 + AES-GCM-256).
//
// Commands (run from the repo root):
//   node tools/in-session-portal.js put    <INITIALS> <client password> <prep.json> <library.json>
//        -> reads the client's sessions from the One-on-One Partner Portal, attaches the prep, seals and saves it.
//           Run it AFTER one-on-one-portal.js add, so the newest session is included.
//   node tools/in-session-portal.js remove <INITIALS>
//   COACH_PW=... node tools/in-session-portal.js list            -> who is in the vault (needs the coach's password)
//   COACH_PW=... NEW_PW=... node tools/in-session-portal.js repass
//   COACH_PW=... node tools/in-session-portal.js init            -> creates a new, empty vault (refuses to overwrite)
// The coach's password is case-sensitive and must be at least 12 characters.
// Prep shape: {topic, questions[4-6], bridge, themes[], focus, steps[], progress, note?,
//              principles[{name, definition, applies, say, refs[library keys]}]}
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process"), { webcrypto: crypto, createHash } = require("crypto");
const FILE = path.join(__dirname, "..", "in-session", "vault.json"), ITER = 600000, S = crypto.subtle;
const RSA = { name: "RSA-OAEP", hash: "SHA-256" };
const b64 = u => Buffer.from(u).toString("base64"), un = s => new Uint8Array(Buffer.from(s, "base64"));
const rnd = n => crypto.getRandomValues(new Uint8Array(n));
const load = () => JSON.parse(fs.readFileSync(FILE, "utf8"));
const save = v => { const e = {}; Object.keys(v.entries).sort().forEach(k => e[k] = v.entries[k]); v.entries = e; fs.writeFileSync(FILE, JSON.stringify(v, null, 1) + "\n"); };
const slot = (v, ini) => createHash("sha256").update(v.salt + ini.toUpperCase()).digest("hex").slice(0, 20);
async function pwKey(pw, salt, iter) {
  if (!pw) throw new Error("Set COACH_PW");
  const base = await S.importKey("raw", new TextEncoder().encode(pw.trim()), "PBKDF2", false, ["deriveKey"]);
  return S.deriveKey({ name: "PBKDF2", salt, iterations: iter, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
const strong = pw => { if (!pw || pw.trim().length < 12) throw new Error("Password must be at least 12 characters"); };
async function lockKey(v, pkcs8, pw) {
  strong(pw); const salt = rnd(16), iv = rnd(12);
  v.lock = { salt: b64(salt), iv: b64(iv), iter: ITER, key: b64(await S.encrypt({ name: "AES-GCM", iv }, await pwKey(pw, salt, ITER), pkcs8)) };
}
async function unlockKey(v, pw) { return S.decrypt({ name: "AES-GCM", iv: un(v.lock.iv) }, await pwKey(pw, un(v.lock.salt), v.lock.iter), un(v.lock.key)); }
async function seal(v, obj) {
  const pub = await S.importKey("spki", un(v.pub), RSA, false, ["encrypt"]), raw = rnd(32), iv = rnd(12);
  const k = await S.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  return { k: b64(await S.encrypt(RSA, pub, raw)), iv: b64(iv), data: b64(await S.encrypt({ name: "AES-GCM", iv }, k, new TextEncoder().encode(JSON.stringify(obj)))) };
}
async function open_(e, priv) {
  const k = await S.importKey("raw", await S.decrypt(RSA, priv, un(e.k)), "AES-GCM", false, ["decrypt"]);
  return JSON.parse(new TextDecoder().decode(await S.decrypt({ name: "AES-GCM", iv: un(e.iv) }, k, un(e.data))));
}
function checkPrep(p, lib) {
  for (const f of ["topic", "bridge", "focus", "progress"]) if (typeof p[f] !== "string" || !p[f]) throw new Error("Prep is missing " + f);
  for (const f of ["questions", "themes", "steps", "principles"]) if (!Array.isArray(p[f]) || !p[f].length) throw new Error("Prep is missing " + f);
  if (p.questions.length < 4 || p.questions.length > 6) throw new Error("Prep needs 4 to 6 questions");
  for (const x of p.principles) {
    for (const f of ["name", "definition", "applies", "say"]) if (!x[f]) throw new Error("Principle is missing " + f);
    x.refs = (x.refs || []).map(r => { const s = typeof r === "string" ? lib[r] : r; if (!s || !/^https:\/\//.test(s.url)) throw new Error("Unknown or bad source: " + JSON.stringify(r)); return s; });
    if (!x.refs.length) throw new Error("Principle has no verified source: " + x.name);
  }
}
(async () => {
  const [cmd, ...a] = process.argv.slice(2), PW = process.env.COACH_PW;
  if (cmd === "init") {
    if (fs.existsSync(FILE)) throw new Error("Vault already exists");
    strong(PW);
    const kp = await S.generateKey({ ...RSA, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["encrypt", "decrypt"]);
    const v = { v: 1, salt: b64(rnd(16)), pub: b64(await S.exportKey("spki", kp.publicKey)), entries: {} };
    await lockKey(v, await S.exportKey("pkcs8", kp.privateKey), PW); save(v); console.log("Vault created");
  } else if (cmd === "put") {
    const v = load(), ini = a[0].toUpperCase(), prep = JSON.parse(fs.readFileSync(a[2], "utf8")), lib = JSON.parse(fs.readFileSync(a[3], "utf8"));
    checkPrep(prep, lib);
    const c = JSON.parse(execFileSync("node", [path.join(__dirname, "one-on-one-portal.js"), "read", ini, a[1]], { encoding: "utf8", maxBuffer: 1 << 26 }));
    if (c.members) throw new Error("Use one sibling's initials: " + c.members.map(m => m.initials).join(", "));
    const pub = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "one-on-one-partner-portal", "recaps.json"), "utf8")).athletes;
    const tile = pub.find(t => t.initials === ini || (t.members || []).includes(ini));
    const sessions = (c.sessions || []).slice().sort((x, y) => y.date.localeCompare(x.date));
    prep.from = sessions[0] ? sessions[0].date : null;
    v.entries[slot(v, ini)] = await seal(v, { ini, name: c.name, first: c.first, team: c.team, group: tile.group || "athlete", family: tile.members ? tile.initials : null, sessions, prep });
    save(v); console.log(`${c.name}: prep saved, ${sessions.length} sessions, built from ${prep.from}`);
  } else if (cmd === "remove") {
    const v = load(), s = slot(v, a[0]); if (!v.entries[s]) throw new Error("Not in the vault: " + a[0]); delete v.entries[s]; save(v); console.log("Removed " + a[0]);
  } else if (cmd === "list") {
    const v = load(), priv = await S.importKey("pkcs8", await unlockKey(v, PW), RSA, false, ["decrypt"]);
    for (const e of Object.values(v.entries)) { const c = await open_(e, priv); console.log(`${c.ini}  ${c.name}  ${c.sessions.length} sessions  prep from ${c.prep.from}`); }
  } else if (cmd === "repass") {
    const v = load(); await lockKey(v, await unlockKey(v, PW), process.env.NEW_PW); save(v); console.log("Password changed");
  } else { console.log(fs.readFileSync(__filename, "utf8").split("\n").slice(1, 21).join("\n")); process.exit(1); }
})().catch(e => { console.error("Error: " + (e.name === "OperationError" ? "wrong password" : e.message)); process.exit(1); });
