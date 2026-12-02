import path from "path";
import { readFile, stat } from "fs/promises";

import type { FormImage } from "../../../domain/entities/run-form";
import { InvalidFormAnswersError } from "../../../domain/exceptions/errors";

/**
 * The agent-facing image attachment: a file path plus an optional label.
 * Paths are resolved against the run's working directory (the checkout the
 * OpenCode server was spawned in), so an agent saving a screenshot next to
 * its work can pass the relative path it used.
 */
export interface FormImageSpec {
  readonly path: string;
  readonly label: string;
}

/**
 * Guards against a pathological call ballooning the persisted form row and
 * the forms API response. A 1280-pixel full-page PNG screenshot is typically
 * 50–500 KiB, so two mebibytes per image and eight mebibytes per call leave
 * generous headroom while bounding the worst case. The total is measured
 * after base64 encoding, which is the size the form actually carries.
 */
export const MAX_FORM_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_FORM_IMAGES_TOTAL_BYTES = 8 * 1024 * 1024;

interface SignatureCheck {
  readonly mime: string;
  readonly matches: (bytes: readonly number[]) => boolean;
}

// Magic-byte signatures for the image formats the dashboard renders natively.
// The sniff keeps a non-image file (or a text file named .png) from entering
// the form as a bogus data URL.
const SIGNATURES: readonly SignatureCheck[] = [
  { mime: "image/png", matches: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mime: "image/jpeg", matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: "image/gif", matches: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  {
    mime: "image/webp",
    matches: (b) =>
      b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
  },
];

/**
 * Turns the path specs of an ask_question call into embedded form images.
 * Reads each file, sniffs its signature, enforces the per-image and total
 * size caps, and returns data-URL pairs. Every failure throws
 * InvalidFormAnswersError naming the offending path, so the MCP server can
 * surface it to the agent before any form is created.
 */
export async function readFormImages(
  specs: readonly FormImageSpec[],
  workingDirectory: string,
): Promise<readonly FormImage[]> {
  const images: FormImage[] = [];
  let totalEncodedBytes = 0;
  for (const spec of specs) {
    const resolved = path.isAbsolute(spec.path) ? spec.path : path.resolve(workingDirectory, spec.path);
    const bytes = await readImageFile(resolved);
    if (bytes.byteLength > MAX_FORM_IMAGE_BYTES) {
      throw new InvalidFormAnswersError(
        `Image ${spec.path} is ${bytes.byteLength} bytes, over the ${MAX_FORM_IMAGE_BYTES}-byte per-image limit`,
      );
    }
    const base64 = bytes.toString("base64");
    totalEncodedBytes += base64.length;
    if (totalEncodedBytes > MAX_FORM_IMAGES_TOTAL_BYTES) {
      throw new InvalidFormAnswersError(
        `Images exceed the ${MAX_FORM_IMAGES_TOTAL_BYTES}-byte total limit (${spec.path} tipped it over)`,
      );
    }
    images.push({ label: spec.label, dataUrl: `data:${sniffMime(bytes, spec.path)};base64,${base64}` });
  }
  return images;
}

async function readImageFile(resolved: string): Promise<Buffer> {
  let info;
  try {
    info = await stat(resolved);
  } catch {
    throw new InvalidFormAnswersError(`Image file not found: ${resolved}`);
  }
  if (!info.isFile()) {
    throw new InvalidFormAnswersError(`Image path is not a regular file: ${resolved}`);
  }
  const bytes = await readFile(resolved);
  if (bytes.byteLength === 0) {
    throw new InvalidFormAnswersError(`Image file is empty: ${resolved}`);
  }
  return bytes;
}

function sniffMime(bytes: Buffer, displayPath: string): string {
  const head = Array.from(bytes.subarray(0, 12));
  for (const signature of SIGNATURES) {
    if (signature.matches(head)) {
      return signature.mime;
    }
  }
  throw new InvalidFormAnswersError(
    `Image file ${displayPath} is not a PNG, JPEG, GIF, or WebP image`,
  );
}
