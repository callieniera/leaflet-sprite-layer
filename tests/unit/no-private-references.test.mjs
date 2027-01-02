import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const FORBIDDEN = new RegExp(`\\b${"ii"}${"tc"}\\b`, "i");

function collectFiles(relTargets) {
	const files = [];
	for (const rel of relTargets) {
		const abs = path.join(ROOT, rel);
		if (!existsSync(abs)) continue;
		const st = statSync(abs);
		if (st.isFile()) {
			files.push(abs);
		} else if (st.isDirectory()) {
			for (const entry of readdirSync(abs, { withFileTypes: true })) {
				if (entry.name === "node_modules" || entry.name === ".git") continue;
				const childRel = path.join(rel, entry.name);
				files.push(...collectFiles([childRel]));
			}
		}
	}
	return files;
}

describe("public library hygiene", () => {
	it("contains zero private downstream product references", () => {
		const files = collectFiles([
			"src",
			"scripts",
			"tests",
			"dist",
			"README.md",
			"package.json",
			"LICENSE",
		]);
		const offenders = [];
		for (const file of files) {
			const content = readFileSync(file, "utf8");
			if (FORBIDDEN.test(content)) {
				offenders.push(path.relative(ROOT, file));
			}
		}
		assert.deepEqual(
			offenders,
			[],
			`Forbidden private reference found in: ${offenders.join(", ")}`,
		);
	});
});
