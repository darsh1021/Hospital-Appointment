// Writes docs/openapi.json from the routes (npm run docs:openapi). Re-run when routes change.
import { writeFileSync } from "node:fs";
import { buildOpenApi } from "../src/docs/openapi.js";
import { createApiRouter } from "../src/routes/index.js";

const spec = buildOpenApi(createApiRouter(), { version: "1.0.0" });
writeFileSync("docs/openapi.json", JSON.stringify(spec, null, 2) + "\n");
const operations = Object.values(spec.paths).reduce((n, p) => n + Object.keys(p).length, 0);
console.log(
    `wrote docs/openapi.json: ${operations} operations on ${Object.keys(spec.paths).length} paths`,
);
process.exit(0);
