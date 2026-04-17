const path = require("path");
const { crawlSite } = require("./scanner");

const startUrl = process.argv[2] || "https://nec.edu.in";

crawlSite(startUrl, {
  maxPages: 25,
  maxDepth: 2,
  outputFile: path.join(__dirname, "navigation_tree.json"),
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
