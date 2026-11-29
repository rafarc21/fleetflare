import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Issue #1490: a downstream repo's desktop gate leg runs pytest plus a
 * Python OCR leak-eval over a tools/ folder, so Dockerfile.gate-desktop
 * must ship python3 (with PIL/numpy/pytest) and tesseract (with English
 * traineddata). The Dockerfile proves each of them at BUILD time — the
 * binary checks and imports run inside the repro-sealed apt layer, so a
 * missing package fails the image build, not the downstream leg.
 * Static only, like gate-dockerfile.test.ts: a real build needs a docker
 * daemon, which the gate lacks; scripts/image-repro-check.sh gate-desktop
 * is the live proof.
 */
const DOCKERFILE = join(import.meta.dir, "..", "..", "container", "Dockerfile.gate-desktop");
const src = readFileSync(DOCKERFILE, "utf8");

/** Dockerfile text with comment lines dropped, so a commented-out install never passes. */
const code = src
  .split("\n")
  .filter((l) => !l.trimStart().startsWith("#"))
  .join("\n");

describe("Dockerfile.gate-desktop ships the OCR eval leg's tools (#1490)", () => {
  test("installs python3, PIL, numpy, pytest, tesseract and English traineddata from the apt snapshot", () => {
    const pkgs = [
      "python3", "python3-pil", "python3-numpy", "python3-pytest",
      "tesseract-ocr", "tesseract-ocr-eng",
    ];
    for (const pkg of pkgs) {
      expect(code).toMatch(new RegExp(`apt-get install -y --no-install-recommends[^&]*\\b${pkg}(?!\\w)`));
    }
  });

  test("proves the python interpreter and the eval's imports at build time", () => {
    expect(code).toMatch(/python3 --version/);
    expect(code).toMatch(/python3 -c 'import PIL, numpy, pytest'/);
  });

  test("proves the tesseract binary and its English language at build time", () => {
    expect(code).toMatch(/tesseract --version/);
    expect(code).toMatch(/tesseract --list-langs \| grep -qx eng/);
  });
});
