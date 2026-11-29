import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Issue #1490: a downstream repo's desktop gate leg runs an env check plus
 * pytest and a Python OCR leak-eval over a tools/ folder, and its env check
 * fails unless Pillow==10.4.0, numpy==1.26.4 and pytest==7.4.4 are EXACTLY
 * those versions. Trixie's Debian packages give 9.4/1.24/7.2, and numpy
 * 1.26.4 has no cp313 wheel for trixie's python3.13, so the image pins a
 * CPython 3.12 (python-build-standalone) whose venv on PATH carries the
 * three pins pip-installed --require-hashes.
 *
 * The Dockerfile proves every version inside the repro-sealed layer, so a
 * wrong pin fails the image build, not the downstream leg. Static only, like
 * gate-dockerfile.test.ts: a real build needs a docker daemon, which the gate
 * lacks; scripts/image-repro-check.sh gate-desktop is the live proof.
 */
const DOCKERFILE = join(import.meta.dir, "..", "..", "container", "Dockerfile.gate-desktop");
const src = readFileSync(DOCKERFILE, "utf8");

/** Dockerfile text with comment lines dropped, so a commented-out install never passes. */
const code = src
  .split("\n")
  .filter((l) => !l.trimStart().startsWith("#"))
  .join("\n");

describe("Dockerfile.gate-desktop ships the OCR eval leg's tools (#1490)", () => {
  test("installs tesseract and English traineddata from the apt snapshot", () => {
    for (const pkg of ["tesseract-ocr", "tesseract-ocr-eng"]) {
      expect(code).toMatch(new RegExp(`apt-get install -y --no-install-recommends[^&]*\\b${pkg}(?!\\w)`));
    }
  });

  test("installs CPython 3.12 from a sha256-verified python-build-standalone tarball", () => {
    // numpy 1.26.4 has no cp313 wheel, so the pins cannot ride trixie's own
    // python3.13: a pinned 3.12 interpreter is what the venv is built from.
    expect(code).toMatch(
      /python-build-standalone\/releases\/download\/[^ ]+\/cpython-3\.12\.\d+(?:\+|%2B)[^ ]*x86_64-unknown-linux-gnu-install_only\.tar\.gz/,
    );
    expect(code).toMatch(/[0-9a-f]{64}\s+\/tmp\/cpython\.tar\.gz/);
    expect(code).toMatch(/\/opt\/py312\/bin\/python3\.12 -m venv \/opt\/ocr-eval/);
  });

  test("pins exactly Pillow 10.4.0, numpy 1.26.4, pytest 7.4.4, each hash-locked", () => {
    for (const pin of [
      "Pillow==10\\.4\\.0",
      "numpy==1\\.26\\.4",
      "pytest==7\\.4\\.4",
    ]) {
      expect(code).toMatch(new RegExp(`${pin} --hash=sha256:[0-9a-f]{64}`));
    }
    // pytest 7.4.4's own dependency floor: iniconfig, packaging and pluggy ride
    // the same hashed install, or --require-hashes refuses them.
    for (const dep of ["iniconfig", "packaging", "pluggy"]) {
      expect(code).toMatch(new RegExp(`${dep}==[\\d.]+ --hash=sha256:[0-9a-f]{64}`));
    }
    expect(code).toMatch(/pip install --no-cache-dir --no-compile --require-hashes/);
  });

  test("puts the venv's python3 and pytest on PATH ahead of apt's python3", () => {
    expect(code).toMatch(/ln -sf \/opt\/ocr-eval\/bin\/python \/usr\/local\/bin\/python3/);
    expect(code).toMatch(/ln -sf \/opt\/ocr-eval\/bin\/pytest \/usr\/local\/bin\/pytest/);
  });

  test("leaves no bytecode or pip cache churn", () => {
    // `venv` itself compiles ensurepip's pip into __pycache__, and its .pyc
    // files embed the source mtime: two builds then differ, so repro-seal
    // alone cannot save the image id. The step drops every __pycache__.
    expect(code).toMatch(/^ENV PYTHONDONTWRITEBYTECODE=1$/m);
    expect(code).toMatch(/--no-cache-dir/);
    expect(code).toMatch(/--no-compile/);
    expect(code).toMatch(/find \/opt\/ocr-eval -name __pycache__ -type d -prune -exec rm -rf \{\} \+/);
  });

  test("proves tesseract, the interpreter and all three exact versions at build time", () => {
    expect(code).toMatch(/tesseract --version/);
    expect(code).toMatch(/tesseract --list-langs \| grep -qx eng/);
    expect(code).toMatch(/python3 --version/);
    expect(code).toMatch(
      /python3 -c 'import PIL, numpy, pytest; assert \(PIL\.__version__, numpy\.__version__, pytest\.__version__\) == \("10\.4\.0", "1\.26\.4", "7\.4\.4"\)/,
    );
  });
});
