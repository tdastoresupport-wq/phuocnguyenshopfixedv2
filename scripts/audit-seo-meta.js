import fs from "node:fs";
import path from "node:path";

const files = fs.readdirSync("public").filter((f) => f.endsWith(".html"));
for (const f of files) {
  const html = fs.readFileSync(path.join("public", f), "utf8");
  const titleMatch = html.match(/<title>([^<]*)<\/title>/i);
  const descMatch = html.match(
    /<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i
  );
  const canonicalMatch = html.match(
    /<link\s+rel=["']canonical["']\s+href=["']([^"']*)["']/i
  );
  const robotsMatch = html.match(
    /<meta\s+name=["']robots["']\s+content=["']([^"']*)["']/i
  );
  console.log(f + ":");
  console.log("  title: " + (titleMatch ? titleMatch[1] : "MISSING"));
  console.log(
    "  desc: " +
      (descMatch ? descMatch[1].slice(0, 60) + "..." : "MISSING")
  );
  console.log("  canonical: " + (canonicalMatch ? canonicalMatch[1] : "MISSING"));
  console.log("  robots: " + (robotsMatch ? robotsMatch[1] : "DEFAULT"));
}
