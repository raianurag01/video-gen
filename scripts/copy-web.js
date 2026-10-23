// Copies the dashboard and render stages into dist/ after `tsc`.
//
// The server and renderer load pages from `path.resolve(__dirname, "../web")`,
// which is src/web under ts-node but dist/web in a build. tsc only emits .ts
// files, so without this step `npm start` serves no dashboard and every render
// fails to find its stage.
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const from = path.join(root, "src", "web");
const to = path.join(root, "dist", "web");

fs.rmSync(to, { recursive: true, force: true });
fs.cpSync(from, to, { recursive: true });

// Fail the build loudly if a page the server needs did not land.
for (const page of ["index.html", "dashboard.html"]) {
  if (!fs.existsSync(path.join(to, page))) {
    console.error(`copy-web: ${page} missing from ${to}`);
    process.exit(1);
  }
}
console.log(`copy-web: ${path.relative(root, from)} -> ${path.relative(root, to)}`);
