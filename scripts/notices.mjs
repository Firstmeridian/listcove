// Collect the actual packages resolved for the build target. The notice text is
// deduplicated by exact content so hundreds of copies of Apache-2.0 are not bundled.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const host = process.env.CARGO_BUILD_TARGET || /^host: (.+)$/m.exec(execFileSync("rustc", ["-vV"], {encoding:"utf8"}))[1];
const metadata = JSON.parse(execFileSync("cargo", ["metadata","--locked","--format-version","1","--filter-platform",host], {encoding:"utf8",maxBuffer:64*1024*1024}));
const packages = [];
const texts = new Map();
function addText(file) {
  const text = fs.readFileSync(file,"utf8").trim();
  if (!text || text.includes("\0")) return;
  const id = createHash("sha256").update(text).digest("hex");
  texts.set(id,text);
  return id;
}
function notices(dir,deep) {
  const out=[];
  function walk(directory,level) {
    for (const entry of fs.readdirSync(directory,{withFileTypes:true})) {
      const p=path.join(directory,entry.name);
      if (entry.isDirectory()) {
        if (deep && level<5 && ![".git","target","node_modules"].includes(entry.name)) walk(p,level+1);
      } else if (entry.isFile() && /^(licen[cs]e|copying|notice|copyright|unlicense)([._-]|$)/i.test(entry.name)) out.push(p);
    }
  }
  walk(dir,0);
  return out;
}
function record(label,license,url,files) {
  const references=[...new Set(files.map(addText).filter(Boolean))].sort();
  packages.push([label,license||"See the accompanying license file",url||"",references.join(" ")].join("\n"));
}
const resolved=new Set(metadata.resolve.nodes.map(n=>n.id));
for (const p of metadata.packages) {
  if (!p.source || !resolved.has(p.id)) continue;
  const dir=path.dirname(p.manifest_path);
  const files=notices(dir,true);
  if (p.license_file && fs.existsSync(path.resolve(dir,p.license_file))) files.push(path.resolve(dir,p.license_file));
  record(`Rust: ${p.name} ${p.version}`,p.license,p.repository||`https://crates.io/crates/${p.name}/${p.version}`,files);
}
const lock=JSON.parse(fs.readFileSync("package-lock.json","utf8"));
for (const [dir,p] of Object.entries(lock.packages)) {
  if (!dir || p.dev || p.optional || !fs.existsSync(path.join(dir,"package.json"))) continue;
  const m=JSON.parse(fs.readFileSync(path.join(dir,"package.json"),"utf8"));
  record(`npm: ${m.name} ${m.version}`,m.license,`https://www.npmjs.com/package/${m.name}/v/${m.version}`,notices(dir,false));
}
record("Unicode CLDR 48: Simplified Chinese exemplar cities","Unicode-3.0","https://github.com/unicode-org/cldr/tree/release-48",["licenses/Unicode-3.0.txt"]);
const collection=["ListCove — third-party dependencies",`Build target: ${host}`,...packages.sort(),"License and notice texts",...[...texts].sort(([a],[b])=>a.localeCompare(b)).map(([id,text])=>`${id}\n${text}`)].join("\n\n");
fs.writeFileSync("src-tauri/resources/licenses/Third-party.txt",collection+"\n");
console.log(`Collected ${packages.length} package entries and ${texts.size} distinct notices for ${host}`);
