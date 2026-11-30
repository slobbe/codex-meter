import { readFileSync } from "node:fs";

const metadata = JSON.parse(readFileSync("src/metadata.json", "utf8"));
const schema = readFileSync(`src/schemas/${metadata["settings-schema"]}.gschema.xml`, "utf8");

const messages = [
    metadata.description,
    ...Array.from(schema.matchAll(/<(summary|description)>(.*?)<\/\1>/gs), ([, , text]) => text),
];

for (const message of messages) console.log(`_(${JSON.stringify(message)});`);
