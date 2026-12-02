import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  readFormImages,
  MAX_FORM_IMAGE_BYTES,
  MAX_FORM_IMAGES_TOTAL_BYTES,
  type FormImageSpec,
} from "../src/infra/adapters/opencode/run-form-image-reader";
import { InvalidFormAnswersError } from "../src/domain/exceptions/errors";

// Minimal valid image headers so the reader's signature sniffing has real
// bytes to work with without depending on fixture binaries.
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const GIF_HEADER = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const WEBP_HEADER = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

describe("readFormImages", () => {
  let work: string;
  let other: string;

  beforeEach(async () => {
    work = await mkdtemp(path.join(tmpdir(), "form-images-"));
    other = await mkdtemp(path.join(tmpdir(), "form-images-other-"));
  });

  afterEach(async () => {
    await rm(work, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  });

  it("embeds a PNG file as a data URL with the sniffed MIME type and label", async () => {
    const file = path.join(work, "variant-a.png");
    await writeFile(file, Buffer.concat([PNG_HEADER, Buffer.alloc(32, 1)]));

    const images = await readFormImages([{ path: file, label: "Option A — two-pane layout" }], work);

    expect(images).toHaveLength(1);
    expect(images[0].label).toBe("Option A — two-pane layout");
    expect(images[0].dataUrl).toMatch(/^data:image\/png;base64,/);
    expect(Buffer.from(images[0].dataUrl.split(",")[1] ?? "", "base64").subarray(0, 8)).toEqual(PNG_HEADER);
  });

  it("sniffs JPEG, GIF, and WebP signatures", async () => {
    const jpeg = path.join(work, "a.jpg");
    const gif = path.join(work, "b.gif");
    const webp = path.join(work, "c.webp");
    await writeFile(jpeg, Buffer.concat([JPEG_HEADER, Buffer.alloc(8, 2)]));
    await writeFile(gif, Buffer.concat([GIF_HEADER, Buffer.alloc(8, 3)]));
    await writeFile(webp, Buffer.concat([WEBP_HEADER, Buffer.alloc(8, 4)]));

    const images = await readFormImages(
      [
        { path: "a.jpg", label: "" },
        { path: "b.gif", label: "" },
        { path: "c.webp", label: "" },
      ],
      work,
    );

    expect(images.map((image) => image.dataUrl.split(";")[0])).toEqual([
      "data:image/jpeg",
      "data:image/gif",
      "data:image/webp",
    ]);
  });

  it("resolves a relative path against the working directory, not the process cwd", async () => {
    await mkdir(path.join(work, "shots"));
    const file = path.join(work, "shots", "mock.png");
    await writeFile(file, Buffer.concat([PNG_HEADER, Buffer.alloc(16, 7)]));

    const images = await readFormImages([{ path: "shots/mock.png", label: "relative" }], work);

    expect(images).toHaveLength(1);
    expect(images[0].label).toBe("relative");
  });

  it("accepts an absolute path even when the working directory differs", async () => {
    const file = path.join(other, "abs.png");
    await writeFile(file, Buffer.concat([PNG_HEADER, Buffer.alloc(16, 9)]));

    const images = await readFormImages([{ path: file, label: "abs" }], work);

    expect(images).toHaveLength(1);
  });

  it("rejects a missing file naming the path", async () => {
    const specs: FormImageSpec[] = [{ path: path.join(work, "nope.png"), label: "" }];
    await expect(readFormImages(specs, work)).rejects.toBeInstanceOf(InvalidFormAnswersError);
    await expect(readFormImages(specs, work)).rejects.toThrow(/not found/);
  });

  it("rejects a path that is not a regular file", async () => {
    await mkdir(path.join(work, "adir.png"));
    await expect(
      readFormImages([{ path: path.join(work, "adir.png"), label: "" }], work),
    ).rejects.toThrow(/not a regular file/);
  });

  it("rejects an empty file", async () => {
    const file = path.join(work, "empty.png");
    await writeFile(file, Buffer.alloc(0));
    await expect(readFormImages([{ path: file, label: "" }], work)).rejects.toThrow(/empty/);
  });

  it("rejects a file whose signature is not a recognized image format", async () => {
    const file = path.join(work, "not-an-image.png");
    await writeFile(file, Buffer.from("definitely markdown, not pixels"));
    await expect(readFormImages([{ path: file, label: "" }], work)).rejects.toThrow(
      /not a PNG, JPEG, GIF, or WebP/,
    );
  });

  it("rejects an image over the per-image size cap", async () => {
    const file = path.join(work, "huge.png");
    await writeFile(file, Buffer.concat([PNG_HEADER, Buffer.alloc(MAX_FORM_IMAGE_BYTES + 1, 1)]));
    await expect(readFormImages([{ path: file, label: "" }], work)).rejects.toThrow(
      /over the .*-byte per-image limit/,
    );
  });

  it("rejects an image set over the total size cap, naming the tipping image", async () => {
    // Each file stays under the per-image cap (2 MiB raw); four of them
    // together cross the total cap once base64-encoded (~10.1 MiB > 8 MiB).
    const perFileBytes = 1_900_000;
    const files: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const file = path.join(work, `shot-${index}.png`);
      await writeFile(file, Buffer.concat([PNG_HEADER, Buffer.alloc(perFileBytes, index + 1)]));
      files.push(file);
    }
    await expect(
      readFormImages(files.map((file) => ({ path: file, label: "" })), work),
    ).rejects.toThrow(/total limit/);
  });

  it("returns an empty list for an empty spec set", async () => {
    const images = await readFormImages([], work);
    expect(images).toEqual([]);
  });
});
